const assert = require("assert");
const Module = require("module");

// Mock leve de discord.js para permitir execução dos testes unitários sem node_modules instalado
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "discord.js") {
        class MockSlashCommandBuilder {
            constructor() {
                this.name = "";
                this.description = "";
                this.options = [];
                this.defaultMemberPermissions = undefined;
            }
            setName(name) { this.name = name; return this; }
            setDescription(desc) { this.description = desc; return this; }
            setDefaultMemberPermissions(perm) { this.defaultMemberPermissions = perm; return this; }
            addRoleOption(fn) {
                const opt = { setName: n => { opt.name = n; return opt; }, setDescription: () => opt, setRequired: () => opt };
                fn(opt);
                this.options.push(opt);
                return this;
            }
            addUserOption(fn) {
                const opt = { setName: n => { opt.name = n; return opt; }, setDescription: () => opt, setRequired: () => opt };
                fn(opt);
                this.options.push(opt);
                return this;
            }
            toJSON() { return { name: this.name, description: this.description, options: this.options }; }
        }

        class MockEmbedBuilder {
            constructor() { this.data = { fields: [] }; }
            setColor(c) { this.data.color = c; return this; }
            setTimestamp(t) { this.data.timestamp = t; return this; }
            setTitle(t) { this.data.title = t; return this; }
            setAuthor(a) { this.data.author = a; return this; }
            addFields(...args) {
                const flat = Array.isArray(args[0]) ? args[0] : args;
                this.data.fields.push(...flat);
                return this;
            }
            setFooter(f) { this.data.footer = f; return this; }
        }

        return {
            Events: {
                ClientReady: "ready",
                InteractionCreate: "interactionCreate",
                MessageCreate: "messageCreate",
                GuildMemberUpdate: "guildMemberUpdate"
            },
            PermissionFlagsBits: {
                Administrator: 1n << 3n,
                ManageRoles: 1n << 28n,
                ViewChannel: 1n << 10n,
                ReadMessageHistory: 1n << 16n,
                ManageMessages: 1n << 13n
            },
            MessageFlags: {
                Ephemeral: 64
            },
            SlashCommandBuilder: MockSlashCommandBuilder,
            EmbedBuilder: MockEmbedBuilder
        };
    }
    return originalLoad.apply(this, arguments);
};

const config = require("../src/config");
const setCargoCmd = require("../commands/moderacao/setcargo");
const unprotectCmd = require("../commands/moderacao/unprotect");
const videoMonitor = require("../src/videoOnlyMonitor");
const roleProtection = require("../src/roleProtectionManager");

function makeRoleCollection(rolesArray) {
    const map = new Map(rolesArray.map(r => [r.id, r]));
    const highest = rolesArray.reduce((max, r) => (r.position > max.position ? r : max), { id: "0", name: "@everyone", position: 0 });
    return {
        cache: {
            has: id => map.has(id),
            get: id => map.get(id),
            keys: () => map.keys(),
            values: () => map.values(),
            [Symbol.iterator]: () => map[Symbol.iterator]()
        },
        highest
    };
}

function createMockGuild({ botHighestPos = 50, roles = [] } = {}) {
    const roleMap = new Map(roles.map(r => [r.id, r]));
    const memberMap = new Map();

    const mockTextChannel = {
        id: "chan-geral",
        isTextBased: () => true,
        permissionsFor: () => ({ has: () => true }),
        messages: {
            fetch: async () => {
                const now = Date.now();
                const arr = [
                    { id: "m1", author: { id: "victim-1" }, createdTimestamp: now - 1000 },
                    { id: "m2", author: { id: "victim-1" }, createdTimestamp: now - 25 * 60 * 60 * 1000 }, // >24h
                    { id: "m3", author: { id: "other-user" }, createdTimestamp: now - 1000 }
                ];
                return {
                    size: arr.length,
                    filter: fn => {
                        const filtered = arr.filter(fn);
                        return { size: filtered.length, items: filtered };
                    }
                };
            }
        },
        bulkDelete: async (col) => ({ size: col.size })
    };

    const guild = {
        id: "guild-1",
        name: "Servidor Teste",
        ownerId: "owner-1",
        channels: {
            fetch: async () => new Map([["chan-geral", mockTextChannel]])
        },
        roles: {
            cache: {
                get: id => roleMap.get(id),
                has: id => roleMap.has(id)
            },
            fetch: async id => roleMap.get(id) || null
        },
        members: {
            me: {
                id: "bot-1",
                permissions: { has: () => true },
                roles: makeRoleCollection([{ id: "bot-role", name: "Bot", position: botHighestPos }])
            },
            fetchMe: async () => guild.members.me,
            fetch: async arg => {
                const id = typeof arg === "string" ? arg : arg?.user;
                return memberMap.get(id) || null;
            },
            _addMockMember: m => memberMap.set(m.id, m)
        }
    };
    return guild;
}

function createMockMember(guild, { id, tag = "user#0001", roles = [], bot = false } = {}) {
    let currentRoles = [...roles];
    const member = {
        id,
        guild,
        user: { id, tag, username: tag, bot },
        get roles() {
            const col = makeRoleCollection(currentRoles);
            col.add = async (roleOrId) => {
                const rId = typeof roleOrId === "string" ? roleOrId : roleOrId.id;
                const roleObj = guild.roles.cache.get(rId) || roleOrId;
                if (!currentRoles.some(r => r.id === rId)) {
                    currentRoles.push(roleObj);
                }
            };
            col.remove = async (roleOrList) => {
                const ids = Array.isArray(roleOrList)
                    ? roleOrList.map(r => (typeof r === "string" ? r : r.id))
                    : [typeof roleOrList === "string" ? roleOrList : roleOrList.id];
                currentRoles = currentRoles.filter(r => !ids.includes(r.id));
            };
            col.set = async (roleIds) => {
                currentRoles = roleIds.map(rId => guild.roles.cache.get(rId)).filter(Boolean);
            };
            return col;
        }
    };
    guild.members._addMockMember(member);
    return member;
}

function createMockClient() {
    const sentMessages = new Map();
    const listeners = new Map();

    const makeChannel = id => ({
        id,
        isTextBased: () => true,
        send: async payload => {
            if (!sentMessages.has(id)) sentMessages.set(id, []);
            sentMessages.get(id).push(payload);
            return { id: `msg-${Date.now()}` };
        }
    });

    return {
        user: { id: "bot-1", tag: "Bot#0001", displayAvatarURL: () => "https://example.com/a.png" },
        isReady: () => true,
        channels: {
            fetch: async id => makeChannel(id)
        },
        on: (ev, fn) => {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(fn);
        },
        off: (ev, fn) => {
            const arr = listeners.get(ev) || [];
            listeners.set(ev, arr.filter(f => f !== fn));
        },
        sentMessages
    };
}

function createMockInteraction({ client, guild, member, user, permissions = [], options = {} }) {
    const replies = [];
    return {
        client,
        guild,
        member,
        user: user || member.user,
        memberPermissions: {
            has: bit => permissions.includes(bit)
        },
        options: {
            getRole: name => options[name] || null,
            getUser: name => options[name] || null
        },
        reply: async payload => {
            replies.push(payload);
            return payload;
        },
        replies
    };
}

(async () => {
    console.log("🧪 Iniciando testes das novas funcionalidades...\n");

    const { PermissionFlagsBits } = require("discord.js");
    const specialRoleIds = config.setCargoSpecialRoleIds;
    const protectionRoleId = config.roleProtection.roleId;

    assert.deepStrictEqual(
        specialRoleIds,
        ["1309337004387078235", "1555724147773145128", "1562280082024702052"],
        "Os 3 cargos especiais devem estar configurados"
    );

    const roleLow = { id: "role-low", name: "Membro VIP", position: 10, managed: false };
    const roleEqual = { id: "role-equal", name: "Cargo Igual", position: 20, managed: false };
    const roleHigh = { id: "role-high", name: "Admin", position: 30, managed: false };
    const roleManaged = { id: "role-managed", name: "Nitro Booster", position: 5, managed: true };
    const protectionRoleObj = { id: protectionRoleId, name: "Protegido", position: 40, managed: false };
    const specialRoles = specialRoleIds.map(id => ({ id, name: `Especial-${id}`, position: 20, managed: false }));

    const guild = createMockGuild({
        botHighestPos: 50,
        roles: [roleLow, roleEqual, roleHigh, roleManaged, protectionRoleObj, ...specialRoles]
    });
    const client = createMockClient();

    // Inicia managers com mock client
    roleProtection.startRoleProtectionManager(client);
    videoMonitor.startVideoOnlyMonitor(client);

    // ==========================================
    // TESTE 1: Cada um dos 3 cargos especiais pode usar /setcargo
    // ==========================================
    console.log("➡️ Teste 1: Permissão especial /setcargo para os 3 cargos...");
    for (let i = 0; i < specialRoles.length; i++) {
        const execMember = createMockMember(guild, { id: `exec-${i}`, tag: `Exec${i}#0001`, roles: [specialRoles[i]] });
        const targetMember = createMockMember(guild, { id: `target-${i}`, tag: `Target${i}#0001`, roles: [roleHigh] }); // alvo tem cargo alto!

        const interaction = createMockInteraction({
            client,
            guild,
            member: execMember,
            permissions: [], // SEM ManageRoles e SEM Administrator!
            options: { cargo: roleLow, usuario: targetMember.user }
        });

        await setCargoCmd.execute(interaction);
        assert.ok(targetMember.roles.cache.has(roleLow.id), `Cargo especial ${specialRoles[i].id} deve conseguir atribuir cargo abaixo do seu`);
        assert.ok(interaction.replies[0].content.includes("✅"), "Deve responder com sucesso");
    }
    const logsAfterSetCargo = client.sentMessages.get(config.moderationLogChannelId) || [];
    assert.strictEqual(logsAfterSetCargo.length, 3, "Deve registrar 3 logs de /setcargo no canal centralizado");
    console.log("✅ Teste 1 concluído!");

    // ==========================================
    // TESTE 2: Cargo especial NÃO pode atribuir cargo igual ou superior ao seu
    // ==========================================
    console.log("\n➡️ Teste 2: Bloqueio de hierarquia no /setcargo...");
    const execSpecial = createMockMember(guild, { id: "exec-hier", roles: [specialRoles[0]] }); // pos 20
    const targetHier = createMockMember(guild, { id: "target-hier", roles: [] });

    for (const forbiddenRole of [roleEqual, roleHigh]) {
        const inter = createMockInteraction({
            client,
            guild,
            member: execSpecial,
            permissions: [],
            options: { cargo: forbiddenRole, usuario: targetHier.user }
        });
        await setCargoCmd.execute(inter);
        assert.ok(!targetHier.roles.cache.has(forbiddenRole.id), `Não pode atribuir ${forbiddenRole.name}`);
        assert.ok(inter.replies[0].content.includes("❌"), "Deve retornar erro de hierarquia");
    }
    console.log("✅ Teste 2 concluído!");

    // ==========================================
    // TESTE 3: Usuário sem cargo especial e sem permissão é bloqueado
    // ==========================================
    console.log("\n➡️ Teste 3: Usuário comum sem permissão é bloqueado...");
    const commonExec = createMockMember(guild, { id: "common-1", roles: [roleLow] });
    const interCommon = createMockInteraction({
        client,
        guild,
        member: commonExec,
        permissions: [],
        options: { cargo: roleLow, usuario: targetHier.user }
    });
    await setCargoCmd.execute(interCommon);
    assert.ok(interCommon.replies[0].content.includes("não tem permissão"), "Usuário comum deve ser bloqueado");
    console.log("✅ Teste 3 concluído!");

    // ==========================================
    // TESTE 4: Canal de vídeos aceita vídeos e rejeita outros conteúdos
    // ==========================================
    console.log("\n➡️ Teste 4: Monitor do canal de vídeos...");
    assert.strictEqual(videoMonitor.classifyVideoMessage({
        content: "olha esse vídeo",
        attachments: [{ contentType: "video/mp4", name: "clip.mp4" }]
    }).allowed, true, "Vídeo MP4 deve ser aceito");

    assert.strictEqual(videoMonitor.classifyVideoMessage({
        content: "",
        attachments: [{ contentType: "image/png", name: "foto.png" }]
    }).allowed, false, "Imagem deve ser rejeitada");

    assert.strictEqual(videoMonitor.classifyVideoMessage({
        content: "oi pessoal",
        attachments: []
    }).allowed, false, "Texto puro deve ser rejeitado");

    assert.strictEqual(videoMonitor.classifyVideoMessage({
        content: "",
        attachments: [
            { contentType: "video/mp4", name: "clip.mp4" },
            { contentType: "image/jpeg", name: "thumb.jpg" }
        ]
    }).allowed, false, "Mensagem com imagem + vídeo deve ser rejeitada");

    // Simula mensagem inválida e válida no canal monitorado usando o listener registrado
    const msgListeners = [];
    const origOn = client.on;
    const videoTestClient = createMockClient();
    videoTestClient.on = (ev, fn) => {
        if (ev === "messageCreate") msgListeners.push(fn);
        origOn(ev, fn);
    };
    videoMonitor.stopVideoOnlyMonitor();
    videoMonitor.startVideoOnlyMonitor(videoTestClient);

    let invalidDeleted = false;
    await msgListeners[0]({
        id: "msg-invalid-1",
        guild,
        channelId: config.videoOnly.channelId,
        author: { id: "bad-user-1", tag: "BadUser#0001", bot: false },
        system: false,
        content: "texto proibido",
        attachments: [],
        embeds: [],
        deletable: true,
        delete: async () => { invalidDeleted = true; }
    });

    assert.strictEqual(invalidDeleted, true, "Mensagem inválida no canal de vídeos deve ser apagada");
    const videoNotifs = videoTestClient.sentMessages.get(config.videoOnly.notifyChannelId) || [];
    assert.strictEqual(videoNotifs.length, 1, "Deve enviar 1 notificação no canal de notificações");
    assert.ok(videoNotifs[0].content.includes("<@bad-user-1>"), "Notificação deve mencionar o autor real");

    const videoLogs = videoTestClient.sentMessages.get(config.moderationLogChannelId) || [];
    assert.strictEqual(videoLogs.length, 1, "Deve registrar 1 log no canal centralizado");

    // Mensagem válida (vídeo) NÃO deve gerar notificação nem ser apagada
    let validDeleted = false;
    await msgListeners[0]({
        id: "msg-valid-1",
        guild,
        channelId: config.videoOnly.channelId,
        author: { id: "good-user-1", tag: "GoodUser#0001", bot: false },
        system: false,
        content: "",
        attachments: [{ contentType: "video/mp4", name: "gameplay.mp4" }],
        embeds: [],
        deletable: true,
        delete: async () => { validDeleted = true; }
    });
    assert.strictEqual(validDeleted, false, "Vídeo válido não deve ser apagado");
    assert.strictEqual((videoTestClient.sentMessages.get(config.videoOnly.notifyChannelId) || []).length, 1, "Vídeo válido não deve gerar notificação");

    videoMonitor.stopVideoOnlyMonitor();
    videoMonitor.startVideoOnlyMonitor(client);
    console.log("✅ Teste 4 concluído!");

    // ==========================================
    // TESTE 5: Proteção via mensagem no canal + bloqueio no /setcargo + /unprotect
    // ==========================================
    console.log("\n➡️ Teste 5: Sistema de proteção de cargos (mensagem, bloqueio, unprotect)...");
    const victim = createMockMember(guild, { id: "victim-1", tag: "Victim#0001", roles: [roleLow, roleManaged] });

    const protResult = await roleProtection.applyProtection(victim, {
        reason: `Mensagem enviada no canal monitorado (<#${config.roleProtection.channelId}>)`,
        sourceChannelId: config.roleProtection.channelId,
        deleteRecentMessages: true
    });

    assert.strictEqual(protResult.deletedMessagesCount, 1, "Deve apagar apenas a mensagem das últimas 24h do usuário");

    assert.ok(victim.roles.cache.has(protectionRoleId), "Deve ter recebido o cargo de proteção");
    assert.ok(!victim.roles.cache.has(roleLow.id), "Cargo removível deve ter sido removido");
    assert.ok(victim.roles.cache.has(roleManaged.id), "Cargo gerenciado por integração deve ser mantido");
    assert.strictEqual(roleProtection.isMemberProtected(victim), true, "isMemberProtected deve retornar true");

    // Tenta dar cargo via /setcargo para o usuário protegido
    const interBlocked = createMockInteraction({
        client,
        guild,
        member: execSpecial,
        permissions: [],
        options: { cargo: roleLow, usuario: victim.user }
    });
    await setCargoCmd.execute(interBlocked);
    assert.ok(!victim.roles.cache.has(roleLow.id), "Usuário protegido não pode receber cargo via /setcargo");
    assert.ok(interBlocked.replies[0].content.includes("proteção"), "Deve informar bloqueio por proteção");

    // Tenta /unprotect sem permissão
    const interUnprotectDenied = createMockInteraction({
        client,
        guild,
        member: commonExec,
        permissions: [],
        options: { usuario: victim.user }
    });
    await unprotectCmd.execute(interUnprotectDenied);
    assert.ok(victim.roles.cache.has(protectionRoleId), "Usuário comum não pode remover proteção");

    // Executa /unprotect com permissão de Administrador
    const adminExec = createMockMember(guild, { id: "admin-1", tag: "Admin#0001", roles: [{ id: "owner-role", name: "Dono", position: 45, managed: false }] });
    const interUnprotectOk = createMockInteraction({
        client,
        guild,
        member: adminExec,
        permissions: [PermissionFlagsBits.Administrator],
        options: { usuario: victim.user }
    });
    await unprotectCmd.execute(interUnprotectOk);
    assert.ok(!victim.roles.cache.has(protectionRoleId), "Proteção deve ser removida após /unprotect");
    assert.strictEqual(roleProtection.isMemberProtected(victim), false, "isMemberProtected deve retornar false");

    // Agora /setcargo deve voltar a funcionar
    const interSetAfterUnprotect = createMockInteraction({
        client,
        guild,
        member: execSpecial,
        permissions: [],
        options: { cargo: roleLow, usuario: victim.user }
    });
    await setCargoCmd.execute(interSetAfterUnprotect);
    assert.ok(victim.roles.cache.has(roleLow.id), "Usuário desprotegido deve voltar a receber cargos");

    // ==========================================
    // TESTE 6: Aplicação manual do cargo de proteção via guildMemberUpdate
    // ==========================================
    console.log("\n➡️ Teste 6: Aplicação manual do cargo de proteção (guildMemberUpdate)...");
    const manualVictim = createMockMember(guild, { id: "manual-1", tag: "Manual#0001", roles: [roleLow, roleManaged] });
    const oldSnapshot = {
        id: manualVictim.id,
        guild,
        user: manualVictim.user,
        roles: makeRoleCollection([roleLow, roleManaged])
    };
    // Simula admin adicionando o cargo de proteção manualmente
    await manualVictim.roles.add(protectionRoleObj);
    await roleProtection._internal.onGuildMemberUpdate(oldSnapshot, manualVictim);

    assert.ok(manualVictim.roles.cache.has(protectionRoleId), "Cargo de proteção deve ser mantido");
    assert.ok(!manualVictim.roles.cache.has(roleLow.id), "Demais cargos removíveis devem ser removidos na aplicação manual");
    assert.ok(manualVictim.roles.cache.has(roleManaged.id), "Cargo gerenciado deve ser mantido");

    roleProtection.stopRoleProtectionManager();
    videoMonitor.stopVideoOnlyMonitor();

    console.log("\n🎉 Todos os testes unitários das novas funcionalidades passaram com sucesso!");
})();
