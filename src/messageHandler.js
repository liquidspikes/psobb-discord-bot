// Discord message handling: the raw-packet DM relay and the main MessageCreate
// handler (commands, AI conversation, tool-calling loop, reply chunking).
const fs = require('fs');
const path = require('path');
const { Events } = require('discord.js');
const { config, MEMORY_DIR } = require('./config');
const { client } = require('./discordClient');
const { model, getModel, candidateModelNames } = require('./model');
const { toolHandlers } = require('./tools');
const { getCurrentPlayerSession } = require('./session');
const { logInfo, logWarn } = require('./actionLog');
const { isFeatureUp, featureForTool, toolDownResult } = require('./healthcheck');
const commands = require('./commands');

const handledMessages = new Set();
const modelCooldownUntil = new Map();

/**
 * Computes HTTP 429 cooldown duration in milliseconds from Gemini API error text.
 */
function compute429CooldownMs(errMessage = '') {
    const msg = String(errMessage || '');
    const delayMatch = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
    const retryMs = delayMatch ? Math.ceil(parseFloat(delayMatch[1]) * 1000) + 5000 : 0;
    if (/per[_\s-]*day|PerDay/i.test(msg)) {
        return Math.max(3600 * 1000, Math.min(retryMs || 3600 * 1000, 18 * 3600 * 1000));
    }
    return Math.max(15 * 1000, Math.min(retryMs || 65 * 1000, 180 * 1000));
}

/**
 * Strips empty thought placeholder parts while keeping functionCall/thoughtSignature intact.
 */
function sanitizeModelParts(parts) {
    if (!Array.isArray(parts)) return [];
    const filtered = parts.filter(
        (p) => p && !(p.thought && (!p.text || p.text === '') && !p.functionCall && !p.thoughtSignature)
    );
    return filtered.length > 0 ? filtered : parts;
}

/**
 * Extracts visible text parts, skipping model reasoning ("thought: true") parts.
 */
function extractResponseText(response) {
    const parts = response?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
        const nonThought = parts
            .filter((p) => p && !p.thought && typeof p.text === 'string')
            .map((p) => p.text)
            .join('');
        if (nonThought.trim()) return nonThought;
    }
    return typeof response?.text === 'function' ? response.text() : '';
}

/**
 * Returns the functionResponse role required by the target model family.
 */
function functionResponseRoleForModel(modelName) {
    // Gemini 3.5+ requires role 'user' for functionResponse turns; legacy 2.x expects 'function'.
    return /^gemini-2\./i.test(String(modelName || '')) ? 'function' : 'user';
}

/**
 * Returns true only when Hex's legacy Gemini AI chat responder is explicitly enabled.
 * Disabled by default so psobb-bot only handles commands and automations (e.g., Tekker).
 */
function isAiChatEnabled(env = process.env) {
    return String(env?.ENABLE_HEX_AI || '').trim() === '1';
}

const ADMIN_OWNER_ID = process.env.ADMIN_AGENT_OWNER_ID || '153904984621056001';
const DROP_KEYWORDS_RE = /\b(drop|drops|drop\s*rate|drop\s*rates|dropchart|drop\s*chart|drop\s*table|drop\s*tables|pouilly|slime|slimes)\b|\b(where|what|who)\s+(drops?|can\s+i\s+(find|farm|hunt))\b/i;

const QUEST_AUTHOR_IDS = new Set(
    (process.env.QUEST_ADMIN_USER_IDS || '153904984621056001,810787678474862604,293499177718251522,115442945917714439,350990733806927872')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
);
const QUEST_DM_RE = /\.qst\b|\b(quest|deploy|remove|delete|replace|update|revise|revision|swap|slot|qid|opm|extermination|solo-extra)\b/i;

async function safeReply(message, options) {
    try {
        return await message.reply(options);
    } catch (err) {
        // If message was deleted or reference is unknown (code 50035 or 10008 or message_reference error)
        if (err.code === 50035 || err.code === 10008 || (err.message && err.message.includes('message_reference'))) {
            try {
                if (message.channel && typeof message.channel.send === 'function') {
                    return await message.channel.send(options);
                }
            } catch (chanErr) {
                console.error('[SAFE_REPLY] Fallback channel send failed:', chanErr.message);
            }
        } else {
            console.error('[SAFE_REPLY] Reply failed:', err.message);
        }
    }
}

function registerMessageHandlers() {
    client.on("raw", async (packet) => {
        if (packet.t === "MESSAGE_CREATE") {
            if (!packet.d.guild_id) {
                try {
                    const channel = await client.channels.fetch(packet.d.channel_id);
                    const message = await channel.messages.fetch(packet.d.id);
                    if (message && !handledMessages.has(message.id)) {
                        client.emit(Events.MessageCreate, message);
                    }
                } catch (e) {}
            }
        }
    });

    // Listen to reactions to track unique active users for the tekker challenge
    client.on(Events.MessageReactionAdd, async (reaction, user) => {
        if (!user || user.bot) return;
        try {
            if (reaction.partial) {
                try { await reaction.fetch(); } catch (_) {}
            }
            if (reaction.message && reaction.message.partial && !reaction.message.guildId) {
                try { await reaction.message.fetch(); } catch (_) {}
            }
            const guild = reaction.message && (
                reaction.message.guild ||
                (reaction.message.guildId ? client.guilds.cache.get(reaction.message.guildId) : null)
            );
            if (!guild) return;

            const { markInteracted } = require('./interactions');
            const interact = markInteracted(user.id);
            const { hasLurkerBadge, clearLurkerBadgeOnActivity } = require('./roleSync');
            let member = guild.members.cache.get(user.id) || null;
            if (!member && interact && interact.wasLurker) {
                member = await guild.members.fetch(user.id).catch(() => null);
            }
            if (member && hasLurkerBadge(member)) {
                await clearLurkerBadgeOnActivity(member).catch(() => {});
            }

            // Skip the tekker scanner when the feature is disabled (dependency
            // down) — otherwise every reaction spams failed tekker_db calls.
            if (isFeatureUp('tekker')) {
                const { trackActivity } = require('./tekkerChallenge');
                await trackActivity(user.id, guild, 'reaction');
            }
        } catch (e) {}
    });
    client.on(Events.InteractionCreate, async (interaction) => {
        if (!interaction.isChatInputCommand()) return;
        if (interaction.commandName === 'guess') {
            try {
                if (isFeatureUp('tekker')) {
                    const { processSlashGuess } = require('./tekkerChallenge');
                    await processSlashGuess(interaction);
                } else {
                    await interaction.reply({ content: '⚠️ The Tekker Challenge feature is currently down/unavailable.', ephemeral: true });
                }
            } catch (e) {
                console.error("[SLASH GUESS ERROR]", e);
                try {
                    const msg = '⚠️ An error occurred while processing your guess.';
                    // processSlashGuess defers early, so by the time most errors fire the
                    // interaction is already deferred — edit it rather than reply.
                    if (interaction.deferred || interaction.replied) {
                        await interaction.editReply({ content: msg });
                    } else {
                        await interaction.reply({ content: msg, ephemeral: true });
                    }
                } catch (replyErr) {}
            }
        } else if (interaction.commandName === 'notify') {
            try {
                const { getPrefs, setPref } = require('./notificationPrefs');
                const type = interaction.options.getString('type');
                const action = interaction.options.getString('action');
                const userId = interaction.user.id;

                if (!type) {
                    const p = getPrefs(userId);
                    return await interaction.reply({
                        content: `🔔 **Notification Preferences**\n` +
                                 `• DMs (Direct Messages): ${p.DM ? '✅ Enabled (push notifications)' : '🔕 Silent (by default)'}\n` +
                                 `• LFG Announcements: ${p.LFG ? '✅ Enabled (push notifications)' : '🔕 Silent (by default)'}\n` +
                                 `• Party Voice Rooms (VC): ${p.VC ? '✅ Enabled (push notifications)' : '🔕 Silent (by default)'}\n\n` +
                                 `*Use \`/notify type:[type] action:on/off\` to change. Silent pings will still highlight in Discord but won't trigger push notifications or sounds.*`,
                        ephemeral: true
                    });
                }

                if (!action) {
                    const p = getPrefs(userId);
                    const val = p[type.toUpperCase()];
                    return await interaction.reply({
                        content: `🔔 **${type} Notifications** are currently: ${val ? '✅ Enabled (push)' : '🔕 Silent (default)'}.`,
                        ephemeral: true
                    });
                }

                const value = action === 'on';
                setPref(userId, type, value);

                return await interaction.reply({
                    content: `✅ Updated! **${type}** push notifications are now **${value ? 'ENABLED' : 'DISABLED (silent)'}**.`,
                    ephemeral: true
                });
            } catch (e) {
                console.error("[SLASH NOTIFY ERROR]", e);
                try {
                    await interaction.reply({ content: '⚠️ An error occurred while managing notification preferences.', ephemeral: true });
                } catch (_) {}
            }
        }
    });

    client.on(Events.MessageCreate, async (message) => {
        if (!message || message.system || handledMessages.has(message.id)) return;
        handledMessages.add(message.id);
        if (handledMessages.size > 1000) handledMessages.clear();

        if (message.author && message.author.bot) return;

        // Mark user as having interacted and auto-clear any lurker badge before the
        // #admin-agent early return so human messages there still update interactions.json.
        if (message.guild && message.author && !message.author.bot) {
            const { markInteracted } = require('./interactions');
            const interact = markInteracted(message.author.id);
            const { hasLurkerBadge, clearLurkerBadgeOnActivity } = require('./roleSync');
            let member = message.member || message.guild.members.cache.get(message.author.id) || null;
            if (!member && interact && interact.wasLurker) {
                member = await message.guild.members.fetch(message.author.id).catch(() => null);
            }
            if (member && hasLurkerBadge(member)) {
                clearLurkerBadgeOnActivity(member).catch(() => {});
            }
        }

        if (message.channel && (message.channel.id === '1571397592196190290' || (process.env.ADMIN_AGENT_CHANNEL_ID && message.channel.id === process.env.ADMIN_AGENT_CHANNEL_ID))) return;

        // Feed non-command activity to the tekker scanner
        if (message.guild && message.author && !message.author.bot) {
            // Skip the tekker scanner when the feature is disabled (dependency
            // down) — otherwise every chat message spams failed tekker_db calls.
            if (!message.content.startsWith('!') && !message.content.startsWith('/') && isFeatureUp('tekker')) {
                const { trackActivity } = require('./tekkerChallenge');
                trackActivity(message.author.id, message.guild, 'message').catch(() => {});
            }
        }

        const isDM = !message.guild;
        const isMentioned = message.mentions.has(client.user);
        const isCommand = message.content.startsWith('!') || message.content.startsWith('/');
        const isConfigChannel = message.channel.id === config.channel_id;

        if (!isDM && !isMentioned && !isCommand && !isConfigChannel) return;
        if (isCommand) {
            // Route every command through the central router. It returns true when
            // the message was consumed (handled, health-gated, or an unknown
            // command to ignore); false only for passthrough commands (!stats,
            // !quests, !progress, !progression) that continue into the AI flow.
            if (await commands.dispatch(message)) return;
        }

        if (!isAiChatEnabled()) {
            return;
        }

        if (isDM && !isCommand && message.author && message.author.id === ADMIN_OWNER_ID) {
            console.log(`[DM] Skipping Hex AI reply on owner DM from ${message.author.tag} (handled by Admin Agent)`);
            return;
        }

        const hasQstAttachment = Boolean(
            message.attachments &&
            message.attachments.some((a) => String(a.name || '').toLowerCase().endsWith('.qst'))
        );
        if (
            isDM &&
            !isCommand &&
            message.author &&
            QUEST_AUTHOR_IDS.has(message.author.id) &&
            (QUEST_DM_RE.test(message.content || '') || hasQstAttachment)
        ) {
            console.log(`[DM] Skipping Hex AI reply on quest-management DM from ${message.author.tag} (handled by Admin Agent)`);
            return;
        }

        console.log("[MSG] From: " + message.author.tag + " | Content: " + message.content);

        try {
            const logLine = `[${new Date().toISOString()}] ${message.author.tag}: ${message.content}\n`;
            fs.appendFileSync(path.join(MEMORY_DIR, 'questions.log'), logLine);
        } catch (e) {
            console.error("Failed to append to questions.log:", e.message);
        }

        try {
            if (message.channel.sendTyping) await message.channel.sendTyping().catch(() => {});

            const rawHistory = await message.channel.messages.fetch({ limit: 50 });
            let historyMsgs = Array.from(rawHistory.values()).reverse().filter(m => m.id !== message.id && !m.content.startsWith('!'));

            if (message.guild) {
                // Isolate public channel history by user
                historyMsgs = historyMsgs.filter(m => {
                    if (m.author.id === message.author.id) return true;
                    if (m.author.id === client.user.id) {
                        if (m.mentions && m.mentions.users.has(message.author.id)) return true;
                        if (m.reference && m.reference.messageId) {
                            const refMsg = rawHistory.get(m.reference.messageId);
                            if (refMsg && refMsg.author.id === message.author.id) return true;
                        }
                    }
                    return false;
                });
                historyMsgs = historyMsgs.slice(-12);
            } else {
                historyMsgs = historyMsgs.slice(-12);
            }

            let historyForAI = [];
            for (const msg of historyMsgs) {
                historyForAI.push({
                    role: msg.author.id === client.user.id ? 'model' : 'user',
                    parts: [{ text: `[${msg.author.username} (ID: ${msg.author.id})]: ${msg.content}` }]
                });
            }

            // Clean up history to meet API requirements
            // 1. Must start with 'user'
            while (historyForAI.length > 0 && historyForAI[0].role === 'model') {
                historyForAI.shift();
            }

            // 2. Must alternate user/model/user/model
            let validHistory = [];
            for (const h of historyForAI) {
                if (validHistory.length > 0 && validHistory[validHistory.length - 1].role === h.role) {
                    validHistory[validHistory.length - 1].parts[0].text += "\n" + h.parts[0].text;
                } else {
                    validHistory.push(h);
                }
            }

            let userMsg = `[${message.author.username} (ID: ${message.author.id})]: ${message.content}`;

            let session = null;
            if (DROP_KEYWORDS_RE.test(message.content)) {
                logInfo('SESSION', `Drops query from ${message.author.tag} — checking online status.`);
                session = await getCurrentPlayerSession(message.author.id);
            }

            let contextStr = "";
            contextStr += `(Current real-world time: ${new Date().toLocaleString()}.)\n`;
            contextStr += `(Active User details - Discord Username: "${message.author.username}", Discord ID: "${message.author.id}")\n`;
            contextStr += `(Only call get_player_info if the user explicitly asks about their own characters, stats, link status, or quest/warp progression; when doing so, pass discord_id: "${message.author.id}". Never call get_player_info on general questions or volunteer character names/levels unprompted.)\n`;
            contextStr += `(CRITICAL DIRECTIVE: NEVER reveal or output the user's Discord ID in your responses under any circumstances. It is an internal identifier. If the user asks for their card, stats, or account details, only report their Guild Card ID, which is the "account_id" returned by get_player_info. If get_player_info returns an error indicating that they are not linked, you MUST instruct them to sign into https://psobb.io/login and link their Discord account in their player dashboard so you can retrieve their character information.)\n`;

            if (session) {
                logInfo('SESSION', `${message.author.tag} online (ID: ${session.sectionId}, Ep: ${session.episode}, Diff: ${session.difficulty})`);
                contextStr += `\n### ACTIVE DROPS FILTER DEFAULTS ###\n`;
                if (session.sectionId) contextStr += `- Section ID: "${session.sectionId}"\n`;
                if (session.episode) contextStr += `- Current Episode: "${session.episode}"\n`;
                if (session.difficulty) contextStr += `- Current Difficulty: "${session.difficulty}"\n`;
                contextStr += `(Use these silently as default search_drops filters unless the user specifies otherwise. Do NOT announce or call out the player's character name, level, class, or online status.)\n`;
            }

            userMsg = `${contextStr}\n${userMsg}`;

            let responseText = null;
            let lastError = null;

            const nowTs = Date.now();
            const activeCandidates = candidateModelNames.filter(
                (m) => (modelCooldownUntil.get(m) || 0) <= nowTs
            );
            // If every model is currently in cooldown, try the one expiring soonest rather than failing flat.
            const orderedModels = activeCandidates.length > 0
                ? activeCandidates
                : [...candidateModelNames].sort(
                      (a, b) => (modelCooldownUntil.get(a) || 0) - (modelCooldownUntil.get(b) || 0)
                  );

            for (const modelName of orderedModels) {
                let modelSuccess = false;
                const fnRole = functionResponseRoleForModel(modelName);

                for (let attempt = 1; attempt <= 2; attempt++) {
                    try {
                        const modelInstance = getModel(modelName);
                        const contents = [
                            ...validHistory,
                            { role: 'user', parts: [{ text: userMsg }] }
                        ];

                        let result = await modelInstance.generateContent({ contents });
                        let response = result.response;

                        let toolIteration = 0;
                        while (response.functionCalls() && toolIteration < 5) {
                            toolIteration++;
                            const rawModelParts = response.candidates?.[0]?.content?.parts || [];
                            contents.push({
                                role: 'model',
                                parts: sanitizeModelParts(rawModelParts)
                            });

                            const toolResults = [];
                            for (const call of response.functionCalls()) {
                                logInfo('TOOL', `${call.name}(${JSON.stringify(call.args)}) [${modelName}] for ${message.author.tag}`);
                                // If this tool's feature was disabled by the startup health check,
                                // return an error the model relays to the user instead of calling
                                // a handler that hits a missing/broken website endpoint.
                                const gatedFeature = featureForTool(call.name);
                                let data;
                                if (gatedFeature && !isFeatureUp(gatedFeature)) {
                                    data = toolDownResult(call.name);
                                    logWarn('TOOL', `Skipped ${call.name} — feature "${gatedFeature}" disabled by failed health check.`);
                                } else {
                                    const handler = toolHandlers[call.name];
                                    data = handler ? await handler(call.args) : { error: "Tool not found" };
                                    if (!handler) logWarn('TOOL', `Unknown tool requested: ${call.name}`);
                                }

                                // Cap tool result size to protect token limits
                                let safeContent = data;
                                if (typeof safeContent === 'string' && safeContent.length > 5000) {
                                    safeContent = safeContent.slice(0, 5000) + '... [truncated]';
                                }

                                toolResults.push({
                                    functionResponse: {
                                        name: call.name,
                                        response: { content: safeContent }
                                    }
                                });
                            }

                            contents.push({ role: fnRole, parts: toolResults });
                            result = await modelInstance.generateContent({ contents });
                            response = result.response;
                        }

                        responseText = extractResponseText(response);
                        modelCooldownUntil.delete(modelName);
                        modelSuccess = true;
                        break;
                    } catch (err) {
                        lastError = err;
                        const errMsg = String(err?.message || err || '');
                        const status = err?.status || errMsg.match(/\[(\d{3})\]/)?.[1];

                        logWarn('AI', `Model ${modelName} attempt ${attempt} failed: ${errMsg}`);

                        if (Number(status) === 429) {
                            const ttlMs = compute429CooldownMs(errMsg);
                            modelCooldownUntil.set(modelName, Date.now() + ttlMs);
                            logWarn('AI', `Cooling down ${modelName} for ${Math.round(ttlMs / 1000)}s after HTTP 429.`);
                            break;
                        }

                        const isTransient =
                            Number(status) === 503 ||
                            err?.code === 'ECONNRESET' ||
                            err?.code === 'ETIMEDOUT' ||
                            errMsg.includes('fetch failed') ||
                            errMsg.includes('operation was aborted');

                        if (attempt < 2 && isTransient) {
                            await new Promise((r) => setTimeout(r, 1500));
                        } else {
                            break;
                        }
                    }
                }
                if (modelSuccess && responseText && responseText.trim()) break;
            }

            if (!responseText || !responseText.trim()) {
                throw lastError || new Error("All AI models failed to respond");
            }

            const splitText = (text, maxLength) => {
                if (text.length <= maxLength) return [text];
                const chunks = [];
                let currentText = text;
                while (currentText.length > maxLength) {
                    let splitIndex = currentText.lastIndexOf('\n', maxLength);
                    if (splitIndex === -1) splitIndex = currentText.lastIndexOf(' ', maxLength);
                    if (splitIndex === -1) splitIndex = maxLength;
                    chunks.push(currentText.substring(0, splitIndex));
                    currentText = currentText.substring(splitIndex).trimStart();
                }
                chunks.push(currentText);
                return chunks;
            };

            if (responseText.length > 2000) {
                const chunks = splitText(responseText, 1950);
                for (const chunk of chunks) await safeReply(message, chunk);
            } else if (responseText.trim()) {
                await safeReply(message, responseText);
            }
        } catch (e) {
            console.error("[AI ERROR]", e.message);
            await safeReply(message, "📡 **Communication Interrupted:** Pioneer 2's link is experiencing interference.");
        }
    });
}

module.exports = {
    registerMessageHandlers,
    compute429CooldownMs,
    sanitizeModelParts,
    extractResponseText,
    functionResponseRoleForModel,
    isAiChatEnabled,
    DROP_KEYWORDS_RE
};
