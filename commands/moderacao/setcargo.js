const {
    SlashCommandBuilder,
    PermissionFlagsBits
} = require("discord.js");

const config = require("../../src/config");
const { sendDiscordLog } = require("../../src/logger");
const { isMemberProtected, logBlockedRoleAssignment } = require("../../src/roleProtectionManager");
const { EPHEMERAL, checkHierarchy, checkRoleManageable } = require("../../src/utils/interactions");

/**
 * Avalia se o executor tem permissão para usar /setcargo (convencional ou cargo especial).
 * Nunca concede permissões administrativas gerais; aplica-se apenas a este comando.
 */
function evaluateSetCargoAccess(interaction) {
    const guild = interaction.guild;
    const executor = interaction.member;
    const isOwner = Boolean(guild && interaction.user.id === guild.ownerId);

    const hasConventionalPerm = Boolean(
        interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ||
        interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles)
    );

    const specialRoleIds = Array.isArray(config.setCargoSpecialRoleIds)
        ? config.setCargoSpecialRoleIds
        : [];

    const matchedSpecialRoleIds = specialRoleIds.filter(roleId =>
        Boolean(executor?.roles?.cache?.has(roleId))
    );
    const hasSpecialRole = matchedSpecialRoleIds.length > 0;

    const allowed = isOwner || hasConventionalPerm || hasSpecialRole;
    const usedSpecialPermission = !isOwner && !hasConventionalPerm && hasSpecialRole;

    return {
        allowed,
        isOwner,
        hasConventionalPerm,
        hasSpecialRole,
        usedSpecialPermission,
        matchedSpecialRoleIds
    };
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName("setcargo")
        .setDescription("Adiciona um cargo a um usuário.")

        .addRoleOption(option =>
            option
                .setName("cargo")
                .setDescription("Cargo que será adicionado.")
                .setRequired(true)
        )

        .addUserOption(option =>
            option
                .setName("usuario")
                .setDescription("Usuário que receberá o cargo.")
                .setRequired(true)
        ),

    async execute(interaction) {
        if (!interaction.guild || !interaction.member) {
            return interaction.reply({
                content: "❌ Este comando só pode ser usado dentro de um servidor.",
                flags: EPHEMERAL
            });
        }

        const access = evaluateSetCargoAccess(interaction);
        if (!access.allowed) {
            return interaction.reply({
                content: "❌ Você não tem permissão para usar este comando.",
                flags: EPHEMERAL
            });
        }

        const cargo = interaction.options.getRole("cargo");
        const usuario = interaction.options.getUser("usuario");

        const membro = await interaction.guild.members
            .fetch(usuario.id)
            .catch(() => null);

        if (!membro) {
            return interaction.reply({
                content: "❌ Usuário não encontrado no servidor.",
                flags: EPHEMERAL
            });
        }

        // Valida permissões do bot, integridade do cargo e regra obrigatória de hierarquia:
        // o executor NUNCA pode atribuir um cargo igual ou superior ao seu cargo mais alto.
        const roleError = checkRoleManageable(interaction, cargo);
        if (roleError) {
            return interaction.reply({
                content: roleError,
                flags: EPHEMERAL
            });
        }

        // Para usuários sem os cargos especiais, mantém a verificação convencional de hierarquia sobre o alvo.
        // Quem possui cargo especial pode atribuir cargos abaixo do seu sem depender das permissões do alvo.
        if (!access.hasSpecialRole && !access.isOwner) {
            const hierarchyError = checkHierarchy(interaction, membro, "atribuir cargo a");
            if (hierarchyError) {
                return interaction.reply({
                    content: hierarchyError,
                    flags: EPHEMERAL
                });
            }
        }

        // Bloqueio do sistema de proteção de cargos (não pode ser contornado por /setcargo)
        if (isMemberProtected(membro)) {
            await logBlockedRoleAssignment(interaction.client, {
                executor: interaction.user,
                targetMember: membro,
                role: cargo,
                source: "Comando /setcargo"
            });

            return interaction.reply({
                content: `🛡️ ${usuario} está com o sistema de proteção de cargos ativo e não pode receber novos cargos. Use \`/unprotect\` primeiro.`,
                flags: EPHEMERAL
            });
        }

        if (membro.roles.cache.has(cargo.id)) {
            return interaction.reply({
                content: `⚠️ ${usuario} já possui o cargo ${cargo}.`,
                flags: EPHEMERAL
            });
        }

        try {
            await membro.roles.add(
                cargo,
                `Cargo adicionado por ${interaction.user.tag || interaction.user.username}${access.usedSpecialPermission ? " (permissão especial)" : ""}`
            );

            await interaction.reply({
                content: `✅ O cargo ${cargo} foi adicionado a ${usuario}.`
            });

            const specialPermText = access.usedSpecialPermission
                ? `Sim (${access.matchedSpecialRoleIds.map(id => `<@&${id}>`).join(", ")})`
                : "Não (Permissão convencional)";

            await sendDiscordLog(interaction.client, {
                channelId: config.moderationLogChannelId,
                title: "🎭 Cargo Atribuído (/setcargo)",
                action: "Atribuição de Cargo",
                user: `${usuario.tag || usuario.username} (${usuario.id})`,
                admin: `${interaction.user.tag || interaction.user.username} (${interaction.user.id})`,
                details: `O cargo **${cargo.name}** (<@&${cargo.id}>) foi atribuído a <@${usuario.id}>.`,
                status: "SUCCESS",
                fields: [
                    { name: "🎭 Cargo Atribuído", value: `${cargo.name} (<@&${cargo.id}>)`, inline: true },
                    { name: "🔑 Permissão Especial", value: specialPermText, inline: true }
                ],
                footer: "Sistema setcargo"
            });
        } catch (error) {
            console.error("❌ Erro ao adicionar cargo:", error);

            await interaction.reply({
                content: "❌ Não consegui adicionar o cargo. Verifique minhas permissões e hierarquia.",
                flags: EPHEMERAL
            });
        }
    },

    _internal: {
        evaluateSetCargoAccess
    }
};
