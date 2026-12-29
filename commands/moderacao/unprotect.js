const {
    SlashCommandBuilder,
    PermissionFlagsBits
} = require("discord.js");

const config = require("../../src/config");
const { removeProtection } = require("../../src/roleProtectionManager");
const { EPHEMERAL, checkRoleManageable } = require("../../src/utils/interactions");

module.exports = {
    data: new SlashCommandBuilder()
        .setName("unprotect")
        .setDescription("Remove o cargo de proteção de um usuário, liberando-o para receber outros cargos.")
        .addUserOption(option =>
            option
                .setName("usuario")
                .setDescription("Usuário que terá a proteção removida.")
                .setRequired(true)
        )
        .setDefaultMemberPermissions(
            PermissionFlagsBits.ManageRoles
        ),

    async execute(interaction) {
        if (!interaction.guild || !interaction.member) {
            return interaction.reply({
                content: "❌ Este comando só pode ser usado dentro de um servidor.",
                flags: EPHEMERAL
            });
        }

        const isOwner = interaction.user.id === interaction.guild.ownerId;
        const hasAdminPerm = Boolean(
            interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ||
            interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles)
        );

        if (!isOwner && !hasAdminPerm) {
            return interaction.reply({
                content: "❌ Você não tem permissão para remover a proteção de outros usuários.",
                flags: EPHEMERAL
            });
        }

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

        const protectionRoleId = String(config.roleProtection?.roleId || "").trim();
        const protectionRole =
            interaction.guild.roles.cache.get(protectionRoleId) ||
            await interaction.guild.roles.fetch(protectionRoleId).catch(() => null);

        if (!protectionRole) {
            return interaction.reply({
                content: "❌ O cargo de proteção configurado não foi encontrado no servidor.",
                flags: EPHEMERAL
            });
        }

        const roleError = checkRoleManageable(interaction, protectionRole);
        if (roleError) {
            return interaction.reply({
                content: roleError,
                flags: EPHEMERAL
            });
        }

        try {
            const result = await removeProtection(membro, interaction.user);

            if (!result.ok) {
                return interaction.reply({
                    content: result.message || "❌ Não foi possível remover a proteção.",
                    flags: EPHEMERAL
                });
            }

            return interaction.reply({
                content: `🔓 Proteção removida de ${usuario}. O usuário agora pode receber outros cargos normalmente.`
            });
        } catch (error) {
            console.error("❌ Erro ao executar /unprotect:", error);

            return interaction.reply({
                content: "❌ Não consegui remover o cargo de proteção. Verifique minhas permissões e hierarquia.",
                flags: EPHEMERAL
            });
        }
    }
};
