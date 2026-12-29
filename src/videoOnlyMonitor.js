const { Events } = require("discord.js");
const config = require("./config");
const { sendDiscordLog } = require("./logger");

let client = null;
let listenerAttached = false;
let shuttingDown = false;

const VIDEO_EXTENSIONS = /\.(mp4|mov|webm|mkv|avi|m4v|wmv|flv|3gp|mpeg|mpg)(\?.*)?$/i;
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|svg|tiff?)(\?.*)?$/i;
const AUDIO_EXTENSIONS = /\.(mp3|wav|ogg|flac|m4a|aac|opus)(\?.*)?$/i;

function logInfo(msg) {
    console.log(`🎬 [VideoOnly] ${msg}`);
}

function logError(msg, err) {
    if (err) {
        console.error(`❌ [VideoOnly] ${msg}`, err.message || err);
    } else {
        console.error(`❌ [VideoOnly] ${msg}`);
    }
}

function isVideoAttachment(attachment) {
    if (!attachment) return false;
    const contentType = String(attachment.contentType || "").toLowerCase();
    if (contentType.startsWith("video/")) {
        return true;
    }
    const nameOrUrl = String(attachment.name || attachment.url || "");
    return VIDEO_EXTENSIONS.test(nameOrUrl);
}

function classifyNonVideoAttachment(attachment) {
    const contentType = String(attachment?.contentType || "").toLowerCase();
    const nameOrUrl = String(attachment?.name || attachment?.url || "");

    if (contentType.startsWith("image/") || IMAGE_EXTENSIONS.test(nameOrUrl)) {
        return "Imagem";
    }
    if (contentType.startsWith("audio/") || AUDIO_EXTENSIONS.test(nameOrUrl)) {
        return "Áudio";
    }
    return "Arquivo/Anexo";
}

/**
 * Classifica se a mensagem contém exclusivamente vídeo(s) ou se viola a regra do canal.
 * @returns {{ allowed: boolean, contentType: string }}
 */
function classifyVideoMessage(message) {
    const attachments = message?.attachments;
    const attachmentList = attachments
        ? (typeof attachments.values === "function" ? [...attachments.values()] : Array.isArray(attachments) ? attachments : [])
        : [];

    if (attachmentList.length > 0) {
        const nonVideos = attachmentList.filter(att => !isVideoAttachment(att));
        if (nonVideos.length === 0) {
            return { allowed: true, contentType: "Vídeo (anexo)" };
        }

        const firstInvalidLabel = classifyNonVideoAttachment(nonVideos[0]);
        const hasAnyVideo = nonVideos.length < attachmentList.length;
        return {
            allowed: false,
            contentType: hasAnyVideo ? `${firstInvalidLabel} + Vídeo` : firstInvalidLabel
        };
    }

    const embeds = Array.isArray(message?.embeds) ? message.embeds : [];
    const hasVideoEmbed = embeds.some(
        embed => embed?.data?.type === "video" || embed?.type === "video" || Boolean(embed?.video?.url)
    );
    if (hasVideoEmbed) {
        return { allowed: true, contentType: "Vídeo (embed)" };
    }

    const stickersSize = message?.stickers?.size ?? (Array.isArray(message?.stickers) ? message.stickers.length : 0);
    if (stickersSize > 0) {
        return { allowed: false, contentType: "Sticker/Figurinha" };
    }

    const text = String(message?.content || "").trim();
    if (/https?:\/\/\S+/i.test(text)) {
        return { allowed: false, contentType: "Texto / Link sem vídeo" };
    }

    return { allowed: false, contentType: "Texto" };
}

async function onMessageCreate(message) {
    if (shuttingDown || !message || !message.guild) return;
    if (message.author?.bot || message.system) return;

    const monitoredChannelId = String(config.videoOnly?.channelId || "").trim();
    if (!monitoredChannelId || message.channelId !== monitoredChannelId) return;

    const classification = classifyVideoMessage(message);
    if (classification.allowed) {
        return;
    }

    let deleted = false;
    let deleteReason = null;

    try {
        if (message.deletable) {
            await message.delete();
            deleted = true;
        } else {
            deleteReason = "Sem permissão para apagar mensagem";
        }
    } catch (err) {
        deleteReason = err.message || "Erro ao apagar";
        logError(`Não foi possível apagar mensagem inválida ${message.id}:`, err);
    }

    // Envia notificação pública no canal de notificações mencionando o autor
    const notifyChannelId = String(config.videoOnly?.notifyChannelId || "").trim();
    if (notifyChannelId) {
        try {
            const notifyChannel = await client.channels.fetch(notifyChannelId).catch(() => null);
            if (notifyChannel && notifyChannel.isTextBased()) {
                await notifyChannel.send({
                    content: `⚠️ <@${message.author.id}> enviou uma mensagem fora das regras no canal de vídeos.`,
                    allowedMentions: { users: [message.author.id] }
                });
            }
        } catch (err) {
            logError(`Erro ao enviar notificação no canal ${notifyChannelId}:`, err);
        }
    }

    // Registra no canal centralizado de logs
    const logChannelId = String(config.moderationLogChannelId || "").trim();
    if (logChannelId) {
        await sendDiscordLog(client, {
            channelId: logChannelId,
            title: "🎬 Conteúdo Bloqueado no Canal de Vídeos",
            action: "Restrição de Canal de Vídeos",
            user: `${message.author.tag || message.author.username} (${message.author.id})`,
            details: `Uma mensagem fora das regras foi detectada no canal <#${message.channelId}>.`,
            status: "WARNING",
            fields: [
                { name: "💬 Canal", value: `<#${message.channelId}>`, inline: true },
                { name: "📦 Tipo de Conteúdo", value: classification.contentType, inline: true },
                {
                    name: "🗑️ Mensagem Apagada",
                    value: deleted ? "✅ Sim" : `❌ Não (${deleteReason || "falha"})`,
                    inline: true
                }
            ],
            footer: "Monitor do Canal de Vídeos"
        });
    }
}

function startVideoOnlyMonitor(discordClient) {
    client = discordClient;
    shuttingDown = false;

    if (!listenerAttached) {
        listenerAttached = true;
        client.on(Events.MessageCreate, onMessageCreate);
        logInfo("Listener de monitoramento do canal de vídeos registrado.");
    }
}

function stopVideoOnlyMonitor() {
    shuttingDown = true;
    if (client && listenerAttached) {
        client.off(Events.MessageCreate, onMessageCreate);
        listenerAttached = false;
    }
}

module.exports = {
    startVideoOnlyMonitor,
    stopVideoOnlyMonitor,
    classifyVideoMessage,
    isVideoAttachment
};
