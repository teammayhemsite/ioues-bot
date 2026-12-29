const { Events, PermissionFlagsBits } = require("discord.js");
const config = require("./config");
const { sendDiscordLog } = require("./logger");

let client = null;
let listenersAttached = false;
let shuttingDown = false;

// Controle de concorrência e prevenção de loops de eventos
const processingUsers = new Set();
// userId -> timestamp até quando ignorar eventos guildMemberUpdate gerados pelo próprio bot
const botMutationCooldowns = new Map();
// userId -> timestamp do último log de bloqueio (evita spam em rajadas de eventos)
const blockedLogCooldowns = new Map();

const BOT_MUTATION_COOLDOWN_MS = 5000;
const BLOCKED_LOG_COOLDOWN_MS = 5000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function logInfo(msg) {
    console.log(`🛡️ [RoleProtection] ${msg}`);
}

function logWarn(msg) {
    console.warn(`⚠️ [RoleProtection] ${msg}`);
}

function logError(msg, err) {
    if (err) {
        console.error(`❌ [RoleProtection] ${msg}`, err.message || err);
    } else {
        console.error(`❌ [RoleProtection] ${msg}`);
    }
}

function getProtectionConfig() {
    return {
        channelId: String(config.roleProtection?.channelId || "").trim(),
        roleId: String(config.roleProtection?.roleId || "").trim(),
        logChannelId: String(config.moderationLogChannelId || "").trim()
    };
}

function markBotMutation(userId) {
    botMutationCooldowns.set(userId, Date.now() + BOT_MUTATION_COOLDOWN_MS);
}

function isBotMutationActive(userId) {
    const expiresAt = botMutationCooldowns.get(userId);
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) {
        botMutationCooldowns.delete(userId);
        return false;
    }
    return true;
}

/**
 * Verifica se o membro está atualmente protegido (possui o cargo de proteção).
 * @param {import('discord.js').GuildMember | null | undefined} member
 * @returns {boolean}
 */
function isMemberProtected(member) {
    const { roleId } = getProtectionConfig();
    if (!roleId || !member?.roles?.cache) return false;
    return member.roles.cache.has(roleId);
}

/**
 * Registra no canal centralizado de logs uma tentativa bloqueada de atribuição de cargo.
 */
async function logBlockedRoleAssignment(discordClient, { executor, targetMember, role, source = "Desconhecido" }) {
    const activeClient = discordClient || client;
    const { roleId, logChannelId } = getProtectionConfig();
    if (!activeClient || !logChannelId || !targetMember) return false;

    const targetId = targetMember.id || targetMember.user?.id;
    const dedupKey = `${targetId}:${role?.id || "unknown"}:${source}`;
    const lastSent = blockedLogCooldowns.get(dedupKey);
    if (lastSent && Date.now() - lastSent < BLOCKED_LOG_COOLDOWN_MS) {
        return false;
    }
    blockedLogCooldowns.set(dedupKey, Date.now());

    const targetLabel = targetMember.user?.tag
        ? `${targetMember.user.tag} (${targetId})`
        : `${targetId}`;

    const executorLabel = executor
        ? `${executor.tag || executor.username || executor} (${executor.id || "?"})`
        : "Sistema / Alteração Manual";

    const roleLabel = role
        ? `${role.name || "Cargo"} (<@&${role.id}>)`
        : "Não especificado";

    return sendDiscordLog(activeClient, {
        channelId: logChannelId,
        title: "🛡️ Atribuição de Cargo Bloqueada (Usuário Protegido)",
        action: "Proteção de Cargos",
        user: targetLabel,
        admin: executor ? executorLabel : undefined,
        details: `A tentativa de atribuir um novo cargo foi bloqueada porque o usuário possui o cargo de proteção (<@&${roleId}>).`,
        status: "DANGER",
        fields: [
            { name: "🎭 Cargo Tentado", value: roleLabel, inline: true },
            { name: "📌 Origem", value: source, inline: true }
        ],
        footer: "Sistema de Proteção de Cargos"
    });
}

/**
 * Apaga as mensagens enviadas pelo usuário nas últimas 24 horas nos canais de texto do servidor.
 * @returns {Promise<number>} quantidade de mensagens apagadas
 */
async function deleteRecentUserMessages(guild, userId, windowMs = TWENTY_FOUR_HOURS_MS) {
    if (!guild || !userId) return 0;

    const botMember = guild.members?.me || await guild.members?.fetchMe?.().catch(() => null);
    if (!botMember) return 0;

    const cutoffTimestamp = Date.now() - windowMs;
    let totalDeleted = 0;

    const channels = await guild.channels.fetch().catch(() => new Map());
    if (!channels) return 0;

    for (const [, channel] of channels) {
        if (!channel || typeof channel.isTextBased !== "function" || !channel.isTextBased() || !channel.messages) {
            continue;
        }

        const perms = typeof channel.permissionsFor === "function" ? channel.permissionsFor(botMember) : null;
        if (
            !perms ||
            !perms.has(PermissionFlagsBits.ViewChannel) ||
            !perms.has(PermissionFlagsBits.ReadMessageHistory) ||
            !perms.has(PermissionFlagsBits.ManageMessages)
        ) {
            continue;
        }

        try {
            const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
            if (!messages || messages.size === 0) continue;

            const userMessages = messages.filter(
                msg => msg.author?.id === userId && msg.createdTimestamp >= cutoffTimestamp
            );

            if (userMessages.size > 0) {
                const deleted = await channel.bulkDelete(userMessages, true).catch(() => null);
                if (deleted) {
                    totalDeleted += deleted.size;
                }
            }
        } catch {
            // Ignora falhas em canais individuais para não interromper os demais
        }
    }

    return totalDeleted;
}

/**
 * Aplica a proteção a um membro:
 * - Remove todos os cargos removíveis (exceto @everyone, gerenciados por integração, acima do bot e o próprio cargo de proteção)
 * - Garante que o cargo de proteção esteja aplicado
 * - Opcionalmente apaga mensagens do usuário das últimas 24h no servidor
 * - Registra tudo no canal centralizado de logs
 */
async function applyProtection(member, { reason = "Proteção ativada", sourceChannelId = null, deleteRecentMessages = false } = {}) {
    if (shuttingDown || !member || !member.guild) return { ok: false, reason: "INVALID_MEMBER" };

    const { roleId, logChannelId } = getProtectionConfig();
    if (!roleId) return { ok: false, reason: "NOT_CONFIGURED" };

    const userId = member.id || member.user?.id;
    if (!userId || member.user?.bot) return { ok: false, reason: "BOT_OR_NO_ID" };

    if (processingUsers.has(userId)) {
        return { ok: false, reason: "ALREADY_PROCESSING" };
    }

    processingUsers.add(userId);
    markBotMutation(userId);

    try {
        // Garante dados atualizados do membro e do bot
        const freshMember = await member.guild.members.fetch({ user: userId, force: true }).catch(() => member);
        const botMember = member.guild.members.me || await member.guild.members.fetchMe().catch(() => null);

        if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
            logError(`Sem permissão "Gerenciar Cargos" (ManageRoles) para proteger ${userId}.`);
            await sendDiscordLog(client, {
                channelId: logChannelId,
                title: "❌ Falha ao Aplicar Proteção de Cargos",
                action: "Proteção de Cargos",
                user: `${freshMember.user?.tag || userId} (${userId})`,
                details: "O bot não possui a permissão **Gerenciar Cargos** no servidor.",
                status: "DANGER",
                fields: [{ name: "📌 Motivo", value: reason, inline: true }],
                footer: "Sistema de Proteção de Cargos"
            });
            return { ok: false, reason: "MISSING_MANAGE_ROLES" };
        }

        const protectionRole =
            member.guild.roles.cache.get(roleId) ||
            await member.guild.roles.fetch(roleId).catch(() => null);

        if (!protectionRole) {
            logError(`Cargo de proteção (${roleId}) não encontrado no servidor "${member.guild.name}".`);
            return { ok: false, reason: "PROTECTION_ROLE_NOT_FOUND" };
        }

        const botHighestPos = botMember.roles.highest.position;
        const canManageProtectionRole = !protectionRole.managed && protectionRole.position < botHighestPos;

        const removableRoles = [];
        const unremovableRoles = [];
        const keptRoleIds = new Set();

        for (const [, role] of freshMember.roles.cache) {
            if (role.id === member.guild.id) continue; // @everyone é implícito
            if (role.id === protectionRole.id) {
                keptRoleIds.add(role.id);
                continue;
            }
            if (role.managed || role.position >= botHighestPos) {
                keptRoleIds.add(role.id);
                if (!role.managed) {
                    unremovableRoles.push(role);
                }
                continue;
            }
            removableRoles.push(role);
        }

        if (canManageProtectionRole) {
            keptRoleIds.add(protectionRole.id);
        }

        let protectionApplied = freshMember.roles.cache.has(protectionRole.id);
        let removedRoles = [];
        let operationError = null;

        const needsUpdate = removableRoles.length > 0 || !protectionApplied;

        if (needsUpdate) {
            markBotMutation(userId);

            // Tenta atualização atômica com roles.set() quando possível
            let setSucceeded = false;
            if (canManageProtectionRole) {
                try {
                    await freshMember.roles.set([...keptRoleIds], reason);
                    removedRoles = removableRoles;
                    protectionApplied = true;
                    setSucceeded = true;
                } catch (err) {
                    logWarn(`roles.set falhou para ${userId} (${err.message}), usando fallback individual.`);
                }
            }

            // Fallback individual caso roles.set falhe ou protectionRole esteja acima do bot
            if (!setSucceeded) {
                if (!protectionApplied && canManageProtectionRole) {
                    try {
                        markBotMutation(userId);
                        await freshMember.roles.add(protectionRole.id, reason);
                        protectionApplied = true;
                    } catch (err) {
                        operationError = `Falha ao aplicar cargo de proteção: ${err.message}`;
                        logError(`Erro ao adicionar cargo de proteção em ${userId}:`, err);
                    }
                } else if (!protectionApplied && !canManageProtectionRole) {
                    operationError = `Hierarquia insuficiente para aplicar o cargo de proteção (${protectionRole.name}).`;
                    logError(operationError);
                }

                if (removableRoles.length > 0) {
                    try {
                        markBotMutation(userId);
                        await freshMember.roles.remove(removableRoles, reason);
                        removedRoles = removableRoles;
                    } catch (err) {
                        // Tenta remover um por um para remover o máximo possível
                        for (const r of removableRoles) {
                            try {
                                markBotMutation(userId);
                                await freshMember.roles.remove(r.id, reason);
                                removedRoles.push(r);
                            } catch {}
                        }
                        if (removedRoles.length < removableRoles.length) {
                            operationError = operationError || `Alguns cargos não puderam ser removidos (${err.message}).`;
                        }
                    }
                }
            }
        } else {
            protectionApplied = freshMember.roles.cache.has(protectionRole.id);
        }

        markBotMutation(userId);

        let deletedMessagesCount = 0;
        if (deleteRecentMessages) {
            deletedMessagesCount = await deleteRecentUserMessages(member.guild, userId);
        }

        const removedSummary = removedRoles.length > 0
            ? removedRoles.map(r => `<@&${r.id}> (${r.name})`).join(", ")
            : "Nenhum cargo removível";

        const fields = [
            { name: "📌 Motivo da Proteção", value: reason, inline: false },
            { name: "🧹 Cargos Removidos", value: removedSummary, inline: false },
            {
                name: "🔒 Cargo de Proteção Aplicado",
                value: protectionApplied ? `✅ Sim (<@&${protectionRole.id}>)` : `❌ Não${operationError ? ` — ${operationError}` : ""}`,
                inline: true
            }
        ];

        if (sourceChannelId) {
            fields.push({ name: "💬 Canal", value: `<#${sourceChannelId}>`, inline: true });
        }

        if (deleteRecentMessages) {
            fields.push({ name: "🗑️ Mensagens Apagadas (24h)", value: `${deletedMessagesCount}`, inline: true });
        }

        if (unremovableRoles.length > 0) {
            fields.push({
                name: "⚠️ Cargos Mantidos (Hierarquia do Bot)",
                value: unremovableRoles.map(r => `<@&${r.id}>`).join(", "),
                inline: false
            });
        }

        logInfo(`Proteção aplicada em ${freshMember.user?.tag || userId} (${userId}) | Motivo: ${reason} | Removidos: ${removedRoles.length}`);

        await sendDiscordLog(client, {
            channelId: logChannelId,
            title: "🛡️ Usuário Protegido",
            action: "Proteção de Cargos Ativada",
            user: `${freshMember.user?.tag || userId} (${userId})`,
            details: `O sistema de proteção de cargos foi ativado para <@${userId}>.`,
            status: protectionApplied && !operationError ? "WARNING" : "DANGER",
            fields,
            footer: "Sistema de Proteção de Cargos"
        });

        return {
            ok: protectionApplied,
            removedCount: removedRoles.length,
            protectionApplied,
            deletedMessagesCount
        };
    } catch (err) {
        logError(`Erro inesperado ao aplicar proteção em ${userId}:`, err);
        return { ok: false, reason: "UNEXPECTED_ERROR", error: err };
    } finally {
        processingUsers.delete(userId);
    }
}

/**
 * Remove o cargo de proteção de um usuário e registra nos logs.
 */
async function removeProtection(member, executorUser) {
    const { roleId, logChannelId } = getProtectionConfig();
    if (!roleId) {
        return { ok: false, message: "❌ Cargo de proteção não configurado." };
    }

    const userId = member.id || member.user?.id;
    const protectionRole =
        member.guild.roles.cache.get(roleId) ||
        await member.guild.roles.fetch(roleId).catch(() => null);

    if (!protectionRole) {
        return { ok: false, message: "❌ O cargo de proteção não foi encontrado no servidor." };
    }

    if (!member.roles.cache.has(roleId)) {
        return { ok: false, notProtected: true, message: `ℹ️ ${member.user} não possui o cargo de proteção.` };
    }

    const botMember = member.guild.members.me || await member.guild.members.fetchMe().catch(() => null);
    if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return { ok: false, message: "❌ Eu não tenho a permissão **Gerenciar Cargos**." };
    }

    if (protectionRole.position >= botMember.roles.highest.position) {
        return { ok: false, message: "❌ Meu cargo precisa estar acima do cargo de proteção para removê-lo." };
    }

    markBotMutation(userId);
    await member.roles.remove(
        protectionRole.id,
        `Proteção removida por ${executorUser.tag || executorUser.username}`
    );
    markBotMutation(userId);

    logInfo(`Proteção REMOVIDA de ${member.user?.tag || userId} (${userId}) por ${executorUser.tag || executorUser.id}`);

    await sendDiscordLog(client, {
        channelId: logChannelId,
        title: "🔓 Proteção de Cargos Removida",
        action: "Comando /unprotect",
        user: `${member.user?.tag || userId} (${userId})`,
        admin: `${executorUser.tag || executorUser.username} (${executorUser.id})`,
        details: `O cargo de proteção (<@&${protectionRole.id}>) foi removido de <@${userId}>. O usuário está liberado para receber cargos novamente.`,
        status: "SUCCESS",
        fields: [
            { name: "✅ Confirmação", value: "Proteção removida com sucesso", inline: true }
        ],
        footer: "Sistema de Proteção de Cargos"
    });

    return { ok: true, role: protectionRole };
}

/**
 * Handler de mensagens no canal monitorado de proteção.
 */
async function onMessageCreate(message) {
    if (shuttingDown || !message || !message.guild) return;
    if (message.author?.bot || message.system) return;

    const { channelId } = getProtectionConfig();
    if (!channelId || message.channelId !== channelId) return;

    const member =
        message.member ||
        await message.guild.members.fetch(message.author.id).catch(() => null);

    if (!member) return;

    await applyProtection(member, {
        reason: `Mensagem enviada no canal monitorado (<#${channelId}>)`,
        sourceChannelId: channelId,
        deleteRecentMessages: true
    });
}

/**
 * Handler de atualização de membro:
 * 1. Detecta aplicação manual do cargo de proteção e executa o mesmo fluxo de limpeza.
 * 2. Bloqueia/reverte qualquer novo cargo adicionado enquanto o usuário estiver protegido.
 */
async function onGuildMemberUpdate(oldMember, newMember) {
    if (shuttingDown || !newMember || !newMember.guild) return;
    if (newMember.user?.bot) return;

    const { roleId } = getProtectionConfig();
    if (!roleId) return;

    const userId = newMember.id;

    // Se o próprio bot está mutando este membro agora (ou acabou de mutar), ignora para evitar loops
    if (processingUsers.has(userId) || isBotMutationActive(userId)) {
        return;
    }

    const hadProtection = Boolean(oldMember?.roles?.cache?.has(roleId));
    const hasProtection = Boolean(newMember.roles?.cache?.has(roleId));

    // Caso 1: Cargo de proteção foi adicionado manualmente
    if (!hadProtection && hasProtection) {
        await applyProtection(newMember, {
            reason: "Aplicação manual do cargo de proteção"
        });
        return;
    }

    // Caso 2: Usuário já estava protegido e recebeu algum novo cargo (ex: adição manual por admin ou outro bot)
    if (hadProtection && hasProtection) {
        const oldRoleIds = new Set(oldMember?.roles?.cache?.keys() || []);
        const addedForbiddenRoles = [];

        for (const [, role] of newMember.roles.cache) {
            if (oldRoleIds.has(role.id)) continue;
            if (role.id === newMember.guild.id) continue;
            if (role.id === roleId) continue;
            if (role.managed) continue;
            addedForbiddenRoles.push(role);
        }

        if (addedForbiddenRoles.length === 0) return;

        const botMember = newMember.guild.members.me || await newMember.guild.members.fetchMe().catch(() => null);
        if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ManageRoles)) return;

        const botHighest = botMember.roles.highest.position;
        const removableAdded = addedForbiddenRoles.filter(r => r.position < botHighest);

        if (removableAdded.length === 0) return;

        processingUsers.add(userId);
        markBotMutation(userId);
        try {
            await newMember.roles.remove(
                removableAdded,
                "Bloqueio automático: usuário possui o cargo de proteção ativo"
            );
            markBotMutation(userId);

            for (const role of removableAdded) {
                await logBlockedRoleAssignment(client, {
                    executor: null,
                    targetMember: newMember,
                    role,
                    source: "Atribuição manual/externa revertida automaticamente"
                });
            }
        } catch (err) {
            logError(`Erro ao reverter cargos adicionados a membro protegido ${userId}:`, err);
        } finally {
            processingUsers.delete(userId);
        }
    }
}

function startRoleProtectionManager(discordClient) {
    client = discordClient;
    shuttingDown = false;

    if (!listenersAttached) {
        listenersAttached = true;
        client.on(Events.MessageCreate, onMessageCreate);
        client.on(Events.GuildMemberUpdate, onGuildMemberUpdate);
        logInfo("Listeners de proteção de cargos registrados.");
    }
}

function stopRoleProtectionManager() {
    shuttingDown = true;
    if (client && listenersAttached) {
        client.off(Events.MessageCreate, onMessageCreate);
        client.off(Events.GuildMemberUpdate, onGuildMemberUpdate);
        listenersAttached = false;
    }
    processingUsers.clear();
    botMutationCooldowns.clear();
    blockedLogCooldowns.clear();
}

module.exports = {
    startRoleProtectionManager,
    stopRoleProtectionManager,
    isMemberProtected,
    applyProtection,
    removeProtection,
    deleteRecentUserMessages,
    logBlockedRoleAssignment,
    _internal: {
        onMessageCreate,
        onGuildMemberUpdate,
        markBotMutation,
        isBotMutationActive
    }
};
