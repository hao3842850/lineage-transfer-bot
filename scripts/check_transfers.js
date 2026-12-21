const puppeteer = require('puppeteer');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ================= 設定區 =================
const TARGET_URL = 'https://helper.lineagem.cc/id/';
const WATCH_SERVERS = ['伊娃', '殷海薩', '戰爭之神'];
const TARGET_ZONES = ['七區'];

const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
let transferMessageId = process.env.DISCORD_MESSAGE_ID || '1572627216464871475';
let enemyLocalMessageId = process.env.ENEMY_LOCAL_MESSAGE_ID || '1578635994075242513';

// 個人監視器 webhook 從 GitHub Actions Secret 讀取
const PERSONAL_WEBHOOK_URL = process.env.PERSONAL_WEBHOOK_URL;
let personalDashboardMessageId = process.env.PERSONAL_DASHBOARD_MESSAGE_ID || '1582229667342061731';

const PERSONAL_TARGETS = [
    {
        zone: '一區',
        server: '月亮女神',
        job: '法師',
        name: '月光下漫步',
        title: '刀劍'
    },
    {
        zone: '三區',
        server: '水蛇',
        job: '騎士',
        name: '鼎富家',
        title: 'G8'
    },
    {
        zone: '十區',
        server: '海陸拜',
        job: '雷神',
        name: '⿁嚇死你',
        title: '嚇死你'
    },
    {
        zone: '十區',
        server: '海陸拜',
        job: '雷神',
        name: '終止蕉易',
        title: '老福'
    },
    {
        zone: '七區',
        server: '伊娃',
        job: '法師',
        name: '逐浪如騁',
        title: '逐浪'
    }
];

const HISTORY_FILE = path.join(__dirname, '../data/notified_history.json');
const RESET_STATE_FILE = path.join(__dirname, '../data/reset_state.json');
const DASHBOARD_MESSAGE_IDS_FILE = path.join(__dirname, '../data/dashboard_message_ids.json');
const ALERT_MESSAGES_FILE = path.join(__dirname, '../data/alert_messages.json');
const ENEMIES_FILE = path.join(__dirname, '../data/enemies.json');
const EXPORT_FILE = path.join(__dirname, '../data/enemy_export.txt');
const PERSONAL_HISTORY_FILE = path.join(__dirname, '../data/personal_name_changes.json');

const MAX_DASHBOARD_ROWS = 20;
const MAX_EMBED_DESC = 3900;
const MAX_COPY_INNER_LENGTH = 1980;
// ==========================================

function loadDashboardMessageIds() {
    if (!fs.existsSync(DASHBOARD_MESSAGE_IDS_FILE)) return;
    try {
        const ids = JSON.parse(fs.readFileSync(DASHBOARD_MESSAGE_IDS_FILE, 'utf8'));
        if (isValidMessageId(ids?.transfer)) transferMessageId = String(ids.transfer);
        if (isValidMessageId(ids?.enemyLocal)) enemyLocalMessageId = String(ids.enemyLocal);
        if (isValidMessageId(ids?.personal)) personalDashboardMessageId = String(ids.personal);
    } catch (err) {
        console.warn('⚠️ 固定看板訊息 ID 無法讀取，使用目前設定的 ID:', err.message);
    }
}

function saveDashboardMessageIds() {
    fs.writeFileSync(DASHBOARD_MESSAGE_IDS_FILE, JSON.stringify({
        transfer: transferMessageId,
        enemyLocal: enemyLocalMessageId,
        personal: personalDashboardMessageId
    }, null, 2), 'utf8');
}

loadDashboardMessageIds();

function formatTwTimestamp(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).formatToParts(date);

    const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return `${map.year}.${map.month}.${map.day} ${map.hour}:${map.minute}:${map.second}`;
}

function buildExportLine(matchedEnemies, timestampStr) {
    if (!matchedEnemies || matchedEnemies.length === 0) {
        return `[${timestampStr}],`;
    }

    // 同一個 [伺服器 <血盟> ] 只建一組，組內玩家名稱去重，避免重複出現
    const groupMap = new Map();
    for (const item of matchedEnemies) {
        const serverName = (item.server || '未知服').trim();
        const clanLabel = (item.matchedClan || item.clan || '未知盟').trim();
        const playerName = (item.player || '').trim();
        if (!playerName) continue;

        const groupKey = `[${serverName} <${clanLabel}> ]`;
        if (!groupMap.has(groupKey)) {
            groupMap.set(groupKey, new Set());
        }
        groupMap.get(groupKey).add(playerName);
    }

    const parts = [`[${timestampStr}]`];
    for (const [groupHeader, playerSet] of groupMap.entries()) {
        parts.push(groupHeader);
        parts.push(...Array.from(playerSet));
    }

    return `${parts.join(',')},`;
}

// 包成單一完整文字框（```...```），並確保不超過 Discord content 2000 字元上限
function formatAsCopyCodeBlock(text, maxInnerLength = MAX_COPY_INNER_LENGTH) {
    const safeText = (text || '').slice(0, maxInnerLength);
    return `\`\`\`\n${safeText}\n\`\`\``;
}

// 防呆讀取 enemies.json：自動清理尾隨逗號，並防止格式錯誤導致腳本中斷
function loadEnemiesConfig() {
    if (!fs.existsSync(ENEMIES_FILE)) {
        return { matchMode: 'includes', enemyClans: [], ignorePlayers: [] };
    }

    const rawText = fs.readFileSync(ENEMIES_FILE, 'utf8');
    let raw;
    try {
        raw = JSON.parse(rawText);
    } catch (err) {
        console.warn('⚠️ enemies.json 格式有誤（可能多打了逗號），嘗試自動修正後重新解析:', err.message);
        try {
            const cleanedText = rawText
                .replace(/^\uFEFF/, '')
                .replace(/,\s*([\]}])/g, '$1');
            raw = JSON.parse(cleanedText);
            console.log('✅ enemies.json 已自動容錯解析成功。');
        } catch (retryErr) {
            console.error('❌ enemies.json 無法解析，將暫以空名單執行以避免中斷主流程:', retryErr.message);
            return { matchMode: 'includes', enemyClans: [], ignorePlayers: [] };
        }
    }

    return {
        matchMode: raw?.matchMode || 'includes',
        enemyClans: Array.isArray(raw?.enemyClans)
            ? raw.enemyClans.map(s => String(s).trim()).filter(Boolean)
            : [],
        ignorePlayers: Array.isArray(raw?.ignorePlayers)
            ? raw.ignorePlayers.map(s => String(s).trim()).filter(Boolean)
            : []
    };
}

function matchEnemyClan(clanName, enemiesConfig) {
    const cleanClan = (clanName || '').trim();
    if (!cleanClan) return null;

    for (const enemy of enemiesConfig.enemyClans) {
        const hit = enemiesConfig.matchMode === 'exact'
            ? cleanClan === enemy
            : cleanClan.includes(enemy);
        if (hit) return enemy;
    }
    return null;
}

function isIgnoredPlayer(playerName, enemiesConfig) {
    const cleanPlayer = (playerName || '').trim();
    if (!cleanPlayer) return false;
    return enemiesConfig.ignorePlayers.includes(cleanPlayer);
}

function getEnemyDisplayIcon(member) {
    if (member?.isLowThreat) return '💤';
    const num = parseInt(member?.rank, 10);
    if (Number.isNaN(num)) return '🔹';
    if (num <= 10) return '🔥';
    if (num <= 50) return '⚔️';
    return '🔹';
}

function loadAlertMessages() {
    if (!fs.existsSync(ALERT_MESSAGES_FILE)) {
        return [];
    }
    try {
        const data = JSON.parse(fs.readFileSync(ALERT_MESSAGES_FILE, 'utf8'));
        return Array.isArray(data) ? data : [];
    } catch (err) {
        console.error('⚠️ 讀取單筆通知 ID 清單失敗，將以空清單處理:', err.message);
        return [];
    }
}

function saveAlertMessages(list) {
    const dir = path.dirname(ALERT_MESSAGES_FILE);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(ALERT_MESSAGES_FILE, JSON.stringify(list, null, 2), 'utf8');
}

function loadPersonalHistory() {
    if (!fs.existsSync(PERSONAL_HISTORY_FILE)) {
        return [];
    }
    try {
        const rawText = fs.readFileSync(PERSONAL_HISTORY_FILE, 'utf8')
            .replace(/^\uFEFF/, '')
            .replace(/,\s*([\]}])/g, '$1');
        const data = JSON.parse(rawText);
        return Array.isArray(data) ? data : [];
    } catch (err) {
        console.error('⚠️ 讀取個人名稱變動紀錄失敗，將以空清單處理:', err.message);
        return [];
    }
}

function savePersonalHistory(list) {
    const dir = path.dirname(PERSONAL_HISTORY_FILE);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(PERSONAL_HISTORY_FILE, JSON.stringify(list, null, 2), 'utf8');
}

function isPersonalWebhookReady(url) {
    return Boolean(url && /^https?:\/\//i.test(String(url).trim()));
}

function isValidMessageId(msgId) {
    return Boolean(msgId && /^\d+$/.test(String(msgId).trim()));
}

async function deleteStoredSingleAlerts() {
    const storedAlerts = loadAlertMessages();
    if (storedAlerts.length === 0) {
        console.log('🧹 沒有需要清理的歷史單筆通知。');
        return true;
    }

    console.log(`🧹 重置時間到，準備刪除 ${storedAlerts.length} 則歷史單筆通知...`);
    const remaining = [];

    for (const entry of storedAlerts) {
        const msgId = typeof entry === 'string' ? entry : entry?.messageId;
        if (!msgId) continue;

        try {
            await axios.delete(`${DISCORD_WEBHOOK_URL}/messages/${msgId}`);
            console.log(`🗑️ 已刪除單筆通知（ID: ${msgId}）`);
        } catch (err) {
            const status = err.response?.status;
            // 404 代表訊息已被手動刪除或不存在，視為已清理；其他錯誤則保留以便下次再試
            if (status === 404) {
                console.log(`ℹ️ 單筆通知已不存在（ID: ${msgId}，404），略過`);
            } else {
                console.error(`❌ 刪除單筆通知失敗（ID: ${msgId}）:`, err.response?.data || err.message);
                remaining.push(entry);
            }
        }
        await new Promise(r => setTimeout(r, 350));
    }

    saveAlertMessages(remaining);
    return remaining.length === 0;
}

function getTaipeiResetKey(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
        hour: '2-digit',
        hour12: false
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const weekdayIndex = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[values.weekday];
    let daysSinceWednesday = (weekdayIndex - 3 + 7) % 7;
    if (daysSinceWednesday === 0 && Number(values.hour) < 18) {
        daysSinceWednesday = 7;
    }

    const resetDate = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)));
    resetDate.setUTCDate(resetDate.getUTCDate() - daysSinceWednesday);
    return resetDate.toISOString().slice(0, 10);
}

function hasTaipeiResetTimePassed(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Taipei',
        weekday: 'short',
        hour: '2-digit',
        hour12: false
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const weekdayIndex = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[values.weekday];
    return weekdayIndex > 3 || (weekdayIndex === 3 && Number(values.hour) >= 18);
}

function loadLastResetKey() {
    if (!fs.existsSync(RESET_STATE_FILE)) return '';
    try {
        const state = JSON.parse(fs.readFileSync(RESET_STATE_FILE, 'utf8'));
        return typeof state?.lastResetKey === 'string' ? state.lastResetKey : '';
    } catch (err) {
        console.warn('⚠️ 每週重置紀錄無法讀取，將重新檢查重置:', err.message);
        return '';
    }
}

function saveLastResetKey(lastResetKey) {
    fs.writeFileSync(RESET_STATE_FILE, JSON.stringify({ lastResetKey }, null, 2), 'utf8');
}

async function sendOrPatchMessage(currentId, payload, label, webhookUrl = DISCORD_WEBHOOK_URL) {
    if (!webhookUrl) return '';

    if (!currentId) {
        try {
            const res = await axios.post(`${webhookUrl}?wait=true`, payload);
            const newId = res.data?.id || '';
            console.log(`🆕 ${label} 尚無第一則訊息，已先傳送（ID: ${newId}）`);
            return newId;
        } catch (err) {
            console.error(`❌ ${label} 傳送第一則訊息失敗:`, err.response?.data || err.message);
            return '';
        }
    }

    try {
        await axios.patch(`${webhookUrl}/messages/${currentId}`, payload);
        console.log(`✅ ${label} 已原地更新（ID: ${currentId}）`);
        return currentId;
    } catch (err) {
        if (err.response?.status === 404) {
            try {
                const res = await axios.post(`${webhookUrl}?wait=true`, payload);
                const newId = res.data?.id || '';
                if (newId) {
                    console.log(`♻️ ${label} 原訊息已不存在，已重新建立（ID: ${newId}）`);
                    return newId;
                }
            } catch (postErr) {
                console.error(`❌ ${label} 原訊息已不存在，重新建立失敗:`, postErr.response?.data || postErr.message);
                return currentId;
            }
        }
        console.error(`❌ ${label} 原地更新失敗（ID: ${currentId}）:`, err.response?.data || err.message);
        return currentId;
    }
}

async function clickElementByText(page, targetText) {
    return page.evaluate((text) => {
        const candidates = Array.from(document.querySelectorAll('button, a, div, span, li'));
        const matched = candidates.find(el => {
            if (!el.offsetParent) return false;
            const t = (el.innerText || el.textContent || '').trim();
            return t === text;
        });
        if (matched) {
            matched.click();
            return true;
        }
        return false;
    }, targetText);
}

async function getServerButtonsInCurrentZone(page) {
    return page.evaluate(() => {
        const zoneLabels = new Set(['一區', '二區', '三區', '四區', '五區', '六區', '七區', '八區', '九區', '十區']);
        const navLabels = new Set(['本服百大', '跨服百大', '大師百大', '搜尋', '自訂名單', '本週移民', '最後更新', '庫傑通知', '說明']);

        const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, div, span, p'));
        const serverHeading = headings.find(el => el.offsetParent && (el.textContent || '').includes('選擇伺服器'));

        let container = null;
        if (serverHeading && serverHeading.parentElement) {
            container = serverHeading.parentElement;
        }

        const pool = container
            ? Array.from(container.querySelectorAll('button, a, div, span'))
            : Array.from(document.querySelectorAll('button'));

        const names = [];
        for (const el of pool) {
            if (!el.offsetParent) continue;
            if (el.querySelector('button')) continue;
            const txt = (el.innerText || el.textContent || '').trim();
            if (!txt || txt.length > 10) continue;
            if (zoneLabels.has(txt) || navLabels.has(txt)) continue;
            if (/^\d+$/.test(txt)) continue;
            if (!names.includes(txt)) {
                names.push(txt);
            }
        }
        return names;
    });
}

async function parseLocalTop100Table(page, zoneName, expectedServer) {
    return page.evaluate(({ zone, fallbackServer }) => {
        const rows = Array.from(document.querySelectorAll('table tbody tr'));
        return rows.map(row => {
            const cols = Array.from(row.querySelectorAll('td')).map(td => td.innerText.trim());
            if (cols.length < 4) return null;

            const hasRank = /^\d+$/.test(cols[0]);
            const rank = hasRank ? cols[0] : '';
            const player = hasRank ? cols[1] : cols[0];
            const job = hasRank ? cols[2] : cols[1];
            const clan = hasRank ? (cols[3] || '') : (cols[2] || '');
            const rowServer = (hasRank ? cols[4] : cols[3]) || fallbackServer;

            if (!player) return null;
            return {
                zone,
                server: rowServer,
                rank,
                player,
                job,
                clan
            };
        }).filter(Boolean);
    }, { zone: zoneName, fallbackServer: expectedServer });
}

async function waitForServerTableUpdate(page, serverName, prevSignature) {
    const start = Date.now();
    while (Date.now() - start < 5000) {
        const info = await page.evaluate(() => {
            const firstRow = document.querySelector('table tbody tr');
            if (!firstRow) return '';
            return firstRow.innerText.replace(/\s+/g, ' ').trim();
        });
        if (info && (info !== prevSignature || info.includes(serverName))) {
            await new Promise(r => setTimeout(r, 400));
            return info;
        }
        await new Promise(r => setTimeout(r, 250));
    }
    return prevSignature;
}

async function scanEnemyInLocalTop100(page, enemiesConfig) {
    console.log('🔍 開始巡檢「本服百大」指定分區各伺服器敵盟名單...');

    await clickElementByText(page, '本服百大');
    await new Promise(r => setTimeout(r, 2000));

    const allLocalRows = [];
    const seenRowKeys = new Set();
    const scannedServerKeys = new Set();

    let lastTableSig = await page.evaluate(() => {
        const firstRow = document.querySelector('table tbody tr');
        return firstRow ? firstRow.innerText.replace(/\s+/g, ' ').trim() : '';
    });

    const appendUniqueRows = (rows) => {
        for (const r of rows) {
            const rowKey = `${r.zone}__${r.server}__${r.rank}__${r.player}__${r.clan}`;
            if (!seenRowKeys.has(rowKey)) {
                seenRowKeys.add(rowKey);
                allLocalRows.push(r);
            }
        }
    };

    for (const zoneName of TARGET_ZONES) {
        const zoneClicked = await clickElementByText(page, zoneName);
        if (!zoneClicked) {
            console.warn(`⚠️ 找不到分區按鈕：${zoneName}`);
            continue;
        }
        await new Promise(r => setTimeout(r, 1000));

        const serverButtons = await getServerButtonsInCurrentZone(page);
        if (serverButtons.length === 0) {
            const rows = await parseLocalTop100Table(page, zoneName, '');
            appendUniqueRows(rows);
            continue;
        }

        for (const serverName of serverButtons) {
            const clicked = await clickElementByText(page, serverName);
            if (!clicked) continue;

            lastTableSig = await waitForServerTableUpdate(page, serverName, lastTableSig);
            const rows = await parseLocalTop100Table(page, zoneName, serverName);

            scannedServerKeys.add(`${zoneName}・${serverName}`);
            appendUniqueRows(rows);
        }
    }

    // allMatchedEnemies：完整上榜名單（含低威脅標記，顯示於 📋 敵盟上榜名單）
    // activeMatchedEnemies：排除低威脅後的名單（用於上方可複製字串與匯出檔）
    const allMatchedEnemies = [];
    const activeMatchedEnemies = [];
    let lowThreatCount = 0;

    for (const row of allLocalRows) {
        const hitClan = matchEnemyClan(row.clan, enemiesConfig);
        if (hitClan) {
            const lowThreat = isIgnoredPlayer(row.player, enemiesConfig);
            if (lowThreat) {
                lowThreatCount++;
            }
            const enriched = {
                ...row,
                matchedClan: hitClan,
                isLowThreat: lowThreat
            };
            allMatchedEnemies.push(enriched);
            if (!lowThreat) {
                activeMatchedEnemies.push(enriched);
            }
        }
    }

    return {
        scannedZonesCount: TARGET_ZONES.length,
        scannedServersCount: scannedServerKeys.size,
        totalRowsCount: allLocalRows.length,
        lowThreatCount,
        allMatchedEnemies,
        activeMatchedEnemies
    };
}

// 個人監視器（觀察本週移民）：原地更新看板 + 名稱變動單筆通知（僅比對目標本身名稱）
async function runPersonalMonitor(transfers, shouldReset, nowUnix) {
    if (!isPersonalWebhookReady(PERSONAL_WEBHOOK_URL)) {
        return;
    }

    let notifiedChanges = shouldReset ? [] : loadPersonalHistory();
    const targets = Array.isArray(PERSONAL_TARGETS) ? PERSONAL_TARGETS : [];

    const statusLines = [];
    const nameChangeAlerts = [];

    for (const target of targets) {
        const currentName = String(target.name || '').trim();
        if (!currentName) continue;

        const zoneText = String(target.zone || '未填分區').trim();
        const serverText = String(target.server || '').trim();
        const jobText = String(target.job || '').trim();
        const titleText = String(target.title || '無稱號').trim();

        // 只比對目標本身的名字（目前名字或移民紀錄的原名），不跨人猜測改名
        const matchedRows = transfers.filter(row => {
            const matchName = row.player === currentName || (row.prevName && row.prevName === currentName);
            if (!matchName) return false;
            if (!serverText) return true;
            return row.targetServer === serverText || row.prevServer === serverText;
        });

        if (matchedRows.length === 0) {
            statusLines.push(
                `🟢 **${titleText}｜${currentName}**\n本週無移民紀錄\n${zoneText}・${serverText || '不限服'}・${jobText || '未知職業'}`
            );
            continue;
        }

        const targetLines = [];
        for (const row of matchedRows) {
            const nameChanged = Boolean(row.prevName && row.prevName !== row.player);
            const beforeName = row.prevName || currentName;
            const afterName = row.player;

            if (nameChanged) {
                targetLines.push(`🔄 \`${beforeName}\` ➜ **${afterName}**`);

                const changeKey = `${titleText}_${beforeName}_${afterName}_${row.prevServer}_${row.targetServer}`;
                if (!notifiedChanges.includes(changeKey)) {
                    notifiedChanges.push(changeKey);
                    nameChangeAlerts.push({
                        zone: zoneText,
                        server: serverText || row.targetServer,
                        job: row.job || jobText || '未知職業',
                        title: titleText,
                        beforeName,
                        afterName,
                        prevServer: row.prevServer,
                        targetServer: row.targetServer,
                        serverGroup: row.serverGroup
                    });
                }
            } else {
                targetLines.push(`🚚 \`${row.prevServer}\` ➜ **${row.targetServer}**`);
            }
        }

        statusLines.push(
            `🔔 **${titleText}｜${matchedRows.at(-1).player}**\n${targetLines.join('\n')}\n${zoneText}・${serverText || '不限服'}・${matchedRows.at(-1).job || jobText || '未知職業'}`
        );
    }

    const statusText = statusLines.length > 0
        ? statusLines.join('\n\n')
        : '目前尚未設定個人追蹤名單。';
    const safeStatusText = statusText.length > MAX_EMBED_DESC
        ? `${statusText.slice(0, MAX_EMBED_DESC - 24)}\n… 名單過長，部分省略`
        : statusText;

    const personalPayload = {
        username: '天堂M 個人監視器',
        embeds: [
            {
                title: '🎯 個人追蹤｜本週移民',
                color: 10181046,
                description: [
                    `更新 <t:${nowUnix}:R>　·　追蹤 **${targets.length}** 位角色`,
                    '',
                    safeStatusText
                ].join('\n'),
                footer: { text: '名稱變動另發通知 · 週三重置' },
                timestamp: new Date().toISOString()
            }
        ]
    };

    const currentPersonalId = isValidMessageId(personalDashboardMessageId)
        ? String(personalDashboardMessageId).trim()
        : '';

    const nextPersonalId = await sendOrPatchMessage(
        currentPersonalId,
        personalPayload,
        '個人監視器看板',
        PERSONAL_WEBHOOK_URL
    );
    if (nextPersonalId) {
        personalDashboardMessageId = nextPersonalId;
        saveDashboardMessageIds();
    }

    for (const alert of nameChangeAlerts) {
        const alertPayload = {
            username: '天堂M 個人改名通知',
            embeds: [
                {
                    author: {
                        name: `🔔 名稱變動｜${alert.title}`
                    },
                    title: `${alert.beforeName} ➜ ${alert.afterName}`,
                    color: 10181046,
                    description: '追蹤角色名稱已變更',
                    fields: [
                        { name: '專屬稱號', value: alert.title, inline: true },
                        { name: '職業', value: alert.job, inline: true },
                        { name: '伺服器', value: `${alert.zone}・${alert.server}`, inline: false },
                        { name: '移民路線', value: `**${alert.prevServer}** ➜ **${alert.targetServer}**`, inline: false },
                        { name: '所屬群組', value: alert.serverGroup || '未提供', inline: true }
                    ],
                    footer: { text: '天堂M 個人監視器 · 名稱變動單筆通知' },
                    timestamp: new Date().toISOString()
                }
            ]
        };

        try {
            await axios.post(`${PERSONAL_WEBHOOK_URL}?wait=true`, alertPayload);
            console.log(`🔔 已發送個人名稱變動通知：${alert.beforeName} ➔ ${alert.afterName} [${alert.title}]`);
            await new Promise(r => setTimeout(r, 1000));
        } catch (err) {
            console.error(`❌ 個人名稱變動通知發送失敗 (${alert.afterName}):`, err.response?.data || err.message);
        }
    }

    if (notifiedChanges.length > 1000) {
        notifiedChanges = notifiedChanges.slice(-1000);
    }
    savePersonalHistory(notifiedChanges);
}

async function run() {
    if (!DISCORD_WEBHOOK_URL) {
        console.error('❌ 錯誤：請確認已設定 DISCORD_WEBHOOK_URL');
        process.exit(1);
    }

    const enemiesConfig = loadEnemiesConfig();

    // 1. 讀取已通知過的歷史紀錄，並處理「每週三 18:00 重置」邏輯
    let notifiedHistory = [];
    const now = new Date();
    const resetKey = getTaipeiResetKey(now);
    const shouldReset = hasTaipeiResetTimePassed(now) && loadLastResetKey() !== resetKey;

    if (shouldReset) {
        console.log(`🔄 開始本週重置（台灣時間週三 18:00，週期 ${resetKey}）：先刪除已發送的單筆通知。`);
        const alertsDeleted = await deleteStoredSingleAlerts();
        if (!alertsDeleted) {
            throw new Error('有單筆通知尚未刪除成功；本次先停止，下一輪會重試刪除。');
        }
        notifiedHistory = [];
        saveLastResetKey(resetKey);
    } else if (fs.existsSync(HISTORY_FILE)) {
        try {
            const parsedHistory = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
            notifiedHistory = Array.isArray(parsedHistory) ? parsedHistory : [];
        } catch (err) {
            console.warn('⚠️ notified_history.json 解析失敗，將重新建立:', err.message);
            notifiedHistory = [];
        }
    } else {
        notifiedHistory = [];
    }

    console.log('🚀 啟動瀏覽器執行任務...');
    const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(TARGET_URL, { waitUntil: 'networkidle2', timeout: 60000 });

    // 原功能：點擊「本週移民」並解析移民名單
    await clickElementByText(page, '本週移民');
    await new Promise(r => setTimeout(r, 3000));

    const transfers = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('table tbody tr'));
        return rows.map(row => {
            const cols = Array.from(row.querySelectorAll('td')).map(td => td.innerText.trim());
            if (cols.length < 6) return null;
            return {
                job: cols[0],
                player: cols[1],
                targetServer: cols[2],
                serverGroup: cols[3],
                prevName: cols[4],
                prevServer: cols[5]
            };
        }).filter(item => item !== null && item.player !== '');
    });

    console.log(`📊 共抓取到 ${transfers.length} 筆移民資料。`);

    // 新功能：巡檢「本服百大」指定分區各伺服器敵盟名單（完整上榜 + 低威脅圖案標記）
    let localEnemyScan = {
        scannedZonesCount: 0,
        scannedServersCount: 0,
        totalRowsCount: 0,
        lowThreatCount: 0,
        allMatchedEnemies: [],
        activeMatchedEnemies: []
    };
    try {
        localEnemyScan = await scanEnemyInLocalTop100(page, enemiesConfig);
        console.log(
            `⚔️ 本服百大巡檢完成：巡檢 ${localEnemyScan.scannedServersCount} 個伺服器，` +
            `上榜共 ${localEnemyScan.allMatchedEnemies.length} 人（含低威脅標記 ${localEnemyScan.lowThreatCount} 人，主力/一般 ${localEnemyScan.activeMatchedEnemies.length} 人）。`
        );
    } catch (err) {
        console.error('❌ 本服百大巡檢失敗:', err.message);
    }

    await browser.close();

    // 產生指定格式的匯出字串並寫入檔案（預設僅匯出主力/一般目標，不含低威脅）
    const tsStr = formatTwTimestamp(now);
    const exportLine = buildExportLine(localEnemyScan.activeMatchedEnemies, tsStr);
    console.log(`📄 匯出格式：${exportLine}`);

    const exportDir = path.dirname(EXPORT_FILE);
    if (!fs.existsSync(exportDir)) {
        fs.mkdirSync(exportDir, { recursive: true });
    }
    fs.appendFileSync(EXPORT_FILE, `${exportLine}\n`, 'utf8');

    // 原功能 4：篩選看板資料 & 過濾出尚未通知過的新警報
    const incomingList = transfers.filter(t => WATCH_SERVERS.includes(t.targetServer));
    const outgoingList = transfers.filter(t => WATCH_SERVERS.includes(t.prevServer));
    const newAlerts = [];

    for (const item of transfers) {
        if (WATCH_SERVERS.includes(item.targetServer)) {
            const recordKey = `IN_${item.player}_${item.targetServer}_${item.prevServer}`;
            if (!notifiedHistory.includes(recordKey)) {
                newAlerts.push({ ...item, alertType: 'IN', recordKey });
                notifiedHistory.push(recordKey);
            }
        }
        if (WATCH_SERVERS.includes(item.prevServer)) {
            const recordKey = `OUT_${item.player}_${item.targetServer}_${item.prevServer}`;
            if (!notifiedHistory.includes(recordKey)) {
                newAlerts.push({ ...item, alertType: 'OUT', recordKey });
                notifiedHistory.push(recordKey);
            }
        }
    }

    // 原功能 動作 A：原地更新【戰情狀態看板】
    const nowUnix = Math.floor(Date.now() / 1000);

    const incomingText = incomingList.length > 0
        ? [
            ...incomingList.slice(0, MAX_DASHBOARD_ROWS).map((item, index) =>
                `**${String(index + 1).padStart(2, '0')} · ${item.player}**　\`${item.job || '未知職業'}\`\n\`${item.prevServer}\` ➜ **${item.targetServer}**`
            ),
            ...(incomingList.length > MAX_DASHBOARD_ROWS
                ? [`> *… 還有 **${incomingList.length - MAX_DASHBOARD_ROWS}** 筆移入紀錄未展開*`]
                : [])
        ].join('\n')
        : '目前沒有角色移入監控伺服器。';

    const outgoingText = outgoingList.length > 0
        ? [
            ...outgoingList.slice(0, MAX_DASHBOARD_ROWS).map((item, index) =>
                `**${String(index + 1).padStart(2, '0')} · ${item.player}**　\`${item.job || '未知職業'}\`\n**${item.prevServer}** ➜ \`${item.targetServer}\``
            ),
            ...(outgoingList.length > MAX_DASHBOARD_ROWS
                ? [`> *… 還有 **${outgoingList.length - MAX_DASHBOARD_ROWS}** 筆移出紀錄未展開*`]
                : [])
        ].join('\n')
        : '目前沒有角色移出監控伺服器。';

    const dashboardPayload = {
        username: '天堂M 移民雷達',
        embeds: [
            {
                title: '📡 本週移民雷達',
                color: 3447003,
                description: `更新 <t:${nowUnix}:R>　·　全服 **${transfers.length}** 筆資料`,
                fields: [
                    { name: '🔴 移入', value: `**${incomingList.length}** 位角色`, inline: true },
                    { name: '🟡 移出', value: `**${outgoingList.length}** 位角色`, inline: true },
                    { name: '🎯 監控伺服器', value: WATCH_SERVERS.join('　·　'), inline: false }
                ],
                footer: { text: '週三 18:00 重置 · 清除單筆通知' },
                timestamp: new Date().toISOString()
            },
            {
                title: `🔴 移入監控｜${incomingList.length} 位`,
                color: 15158332,
                description: incomingText
            },
            {
                title: `🟡 移出監控｜${outgoingList.length} 位`,
                color: 16763904,
                description: outgoingText
            }
        ]
    };

    transferMessageId = await sendOrPatchMessage(transferMessageId, dashboardPayload, '戰情狀態看板');
    saveDashboardMessageIds();

    // 新功能 動作：原地更新【本服百大敵盟看板】（上方可複製文字框 + 完整敵盟上榜名單含圖案標記與說明）
    const groupedEnemies = localEnemyScan.allMatchedEnemies.reduce((acc, person) => {
        const key = `${person.zone || '未知區'}・${person.server || '未知服'}`;
        if (!acc[key]) acc[key] = [];
        acc[key].push(person);
        return acc;
    }, {});

    const legendLine = '🔥 前 10　·　⚔️ 11–50　·　🔹 51–100　·　💤 低威脅';

    let rawEnemyListText = `${legendLine}\n\n✅ 本次巡檢未發現符合條件的敵盟角色。`;
    if (Object.keys(groupedEnemies).length > 0) {
        const blocks = Object.entries(groupedEnemies).map(([serverTitle, members]) => {
            const lines = members.map(m => {
                const icon = getEnemyDisplayIcon(m);
                const rankBadge = m.rank ? `\`#${String(m.rank).padStart(2, '0')}\` ` : '';
                const lowThreatTag = m.isLowThreat ? ' *(低威脅)*' : '';
                return `${icon} ${rankBadge}**${m.player}** *(${m.job || '未知'})* — 血盟 \`${m.clan}\`${lowThreatTag}`;
            }).join('\n');
            return `**${serverTitle}**　·　${members.length} 人\n${lines}`;
        });
        rawEnemyListText = `${legendLine}\n\n${blocks.join('\n\n')}`;
    }

    const enemyListText = rawEnemyListText.length > MAX_EMBED_DESC
        ? `${rawEnemyListText.slice(0, MAX_EMBED_DESC - 30)}\n\n> *… 名單過長已自動截斷*`
        : rawEnemyListText;

    const enemyClanDisplay = enemiesConfig.enemyClans.length > 0
        ? `\`${enemiesConfig.enemyClans.join('、')}\`（${enemiesConfig.matchMode === 'exact' ? '完全比對' : '包含比對'}）`
        : '`未設定`';

    const copyCodeBlock = formatAsCopyCodeBlock(exportLine, MAX_COPY_INNER_LENGTH);

    const enemyLocalPayload = {
        username: '天堂M 百大雷達',
        content: copyCodeBlock,
        embeds: [
            {
                title: '🛡️ 本服百大｜敵盟巡檢',
                color: 15105570,
                description: [
                    `更新 <t:${nowUnix}:R>`,
                    `掃描 **${localEnemyScan.scannedZonesCount}** 區　·　**${localEnemyScan.scannedServersCount}** 服`,
                    `符合 **${localEnemyScan.allMatchedEnemies.length}** 人　·　低威脅 **${localEnemyScan.lowThreatCount}** 人`,
                    `比對：${enemyClanDisplay}`
                ].join('\n'),
                footer: { text: '本服百大即時掃描 · 💤 低威脅仍顯示' }
            },
            {
                title: `📋 巡檢名單｜${localEnemyScan.allMatchedEnemies.length} 人`,
                color: 15158332,
                description: enemyListText,
                timestamp: new Date().toISOString()
            }
        ]
    };

    enemyLocalMessageId = await sendOrPatchMessage(enemyLocalMessageId, enemyLocalPayload, '本服百大敵盟看板');
    saveDashboardMessageIds();

    // 原功能 動作 B：發送【單筆新移民警報】並記錄訊息 ID 供重置時自動刪除
    if (newAlerts.length > 0) {
        console.log(`🚨 發現 ${newAlerts.length} 筆新變動！準備發送單筆警報...`);
        const alertMessages = loadAlertMessages();

        for (const alert of newAlerts) {
            const isIncoming = alert.alertType === 'IN';
            const hasRenamed = Boolean(alert.prevName && alert.prevName !== alert.player);
            const renamedText = hasRenamed
                ? `🔄 已改名（原名 \`${alert.prevName}\`）`
                : `未改名（\`${alert.prevName || alert.player}\`）`;

            const embedPayload = {
                username: '天堂M 移民警報',
                embeds: [
                    {
                        author: {
                            name: isIncoming
                                ? `🔴 移入監控伺服器【${alert.targetServer}】`
                                : `🟡 移出監控伺服器【${alert.prevServer}】`
                        },
                        title: alert.player,
                        color: isIncoming ? 15158332 : 16763904,
                        description: [
                            `\`${alert.prevServer}\` ➜ **${alert.targetServer}**`,
                            renamedText
                        ].join('\n'),
                        fields: [
                            { name: '職業', value: alert.job || '未知職業', inline: true },
                            { name: '所屬群組', value: alert.serverGroup || '未提供', inline: true }
                        ],
                        footer: { text: '移民單筆通知 · 週三重置時清除' },
                        timestamp: new Date().toISOString()
                    }
                ]
            };

            try {
                const res = await axios.post(`${DISCORD_WEBHOOK_URL}?wait=true`, embedPayload);
                const sentId = res.data?.id;
                if (sentId) {
                    alertMessages.push({
                        messageId: sentId,
                        recordKey: alert.recordKey,
                        createdAt: new Date().toISOString()
                    });
                    saveAlertMessages(alertMessages);
                }
                console.log(`✉️ 已發送單筆警報 (${alert.alertType})：${alert.player}${sentId ? `（ID: ${sentId}）` : ''}`);
                await new Promise(r => setTimeout(r, 1000));
            } catch (err) {
                console.error(`❌ 單筆警報發送失敗 (${alert.player}):`, err.response?.data || err.message);
            }
        }
    } else {
        console.log('✅ 目前沒有符合條件的新移民或離開動態。');
    }

    // 執行【個人監視器】（僅觀察本週移民，原地更新看板 + 名稱變動單筆通知）
    try {
        await runPersonalMonitor(transfers, shouldReset, nowUnix);
    } catch (err) {
        console.error('❌ 個人監視器執行失敗:', err.message);
    }

    // 5. 將最新的已通知清單寫回檔案
    if (notifiedHistory.length > 1500) {
        notifiedHistory = notifiedHistory.slice(-1500);
    }
    const dir = path.dirname(HISTORY_FILE);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(notifiedHistory, null, 2));
}

run();
