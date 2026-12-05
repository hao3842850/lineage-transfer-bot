const puppeteer = require('puppeteer');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ================= 設定區 =================
const TARGET_URL = 'https://helper.lineagem.cc/id/';
const WATCH_SERVERS = ['伊娃', '殷海薩'];
const TARGET_ZONES = ['一區', '二區', '三區', '四區', '五區', '六區', '七區'];

const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
let transferMessageId = process.env.DISCORD_MESSAGE_ID || '';
let enemyLocalMessageId = process.env.ENEMY_LOCAL_MESSAGE_ID || '';

const HISTORY_FILE = path.join(__dirname, '../data/notified_history.json');
const ENEMIES_FILE = path.join(__dirname, '../data/enemies.json');
// ==========================================

function loadEnemiesConfig() {
    if (!fs.existsSync(ENEMIES_FILE)) {
        return { matchMode: 'includes', enemyClans: [] };
    }
    const raw = JSON.parse(fs.readFileSync(ENEMIES_FILE, 'utf8'));
    return {
        matchMode: raw.matchMode || 'includes',
        enemyClans: Array.isArray(raw.enemyClans)
            ? raw.enemyClans.map(s => s.trim()).filter(Boolean)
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

// 沒有 messageId 時先 POST 傳送第一則，拿到 id 後回傳；已有 messageId 則直接 PATCH 原地更新
async function sendOrPatchMessage(currentId, payload, label) {
    if (!currentId) {
        try {
            const res = await axios.post(`${DISCORD_WEBHOOK_URL}?wait=true`, payload);
            const newId = res.data?.id || '';
            console.log(`🆕 ${label} 尚無第一則訊息，已先傳送（ID: ${newId}）`);
            return newId;
        } catch (err) {
            console.error(`❌ ${label} 傳送第一則訊息失敗:`, err.response?.data || err.message);
            return '';
        }
    }

    try {
        await axios.patch(`${DISCORD_WEBHOOK_URL}/messages/${currentId}`, payload);
        console.log(`✅ ${label} 已原地更新（ID: ${currentId}）`);
        return currentId;
    } catch (err) {
        console.error(`❌ ${label} 原地更新失敗（ID: ${currentId}）:`, err.response?.data || err.message);
        return currentId;
    }
}

async function parseLocalTop100Table(page, zoneName, serverName) {
    return page.evaluate(({ zone, server }) => {
        const rows = Array.from(document.querySelectorAll('table tbody tr'));
        return rows.map(row => {
            const cols = Array.from(row.querySelectorAll('td')).map(td => td.innerText.trim());
            if (cols.length < 4) return null;

            const hasRank = /^\d+$/.test(cols[0]);
            const rank = hasRank ? cols[0] : '';
            const player = hasRank ? cols[1] : cols[0];
            const job = hasRank ? cols[2] : cols[1];
            const clan = hasRank ? (cols[3] || '') : (cols[2] || '');
            const rowServer = (hasRank ? cols[4] : cols[3]) || server;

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
    }, { zone: zoneName, server: serverName });
}

// 巡檢本服百大七區各伺服器，找出敵盟名單
async function scanEnemyInLocalTop100(page, enemiesConfig) {
    console.log('🔍 開始巡檢「本服百大」七區各伺服器敵盟名單...');

    await page.evaluate(() => {
        const elements = Array.from(document.querySelectorAll('a, button, div, span'));
        const localBtn = elements.find(el => el.textContent.trim() === '本服百大');
        if (localBtn) localBtn.click();
    });
    await new Promise(r => setTimeout(r, 2500));

    const zoneButtons = await page.evaluate((zones) => {
        const els = Array.from(document.querySelectorAll('a, button, div, span, li'));
        return zones.map(z => {
            const found = els.find(el => el.textContent.trim() === z && el.offsetParent !== null);
            return found ? z : null;
        }).filter(Boolean);
    }, TARGET_ZONES);

    const hasSelect = await page.evaluate(() => !!document.querySelector('select'));
    const allLocalRows = [];
    const scannedServers = new Set();

    const collectServersForCurrentZone = async (zoneLabel) => {
        if (!hasSelect) {
            const rows = await parseLocalTop100Table(page, zoneLabel, '');
            rows.forEach(r => {
                if (r.server) scannedServers.add(`${zoneLabel}/${r.server}`);
                allLocalRows.push(r);
            });
            return;
        }

        const options = await page.evaluate(() => {
            const sel = document.querySelector('select');
            if (!sel) return [];
            return Array.from(sel.options)
                .map(o => ({ value: o.value, text: o.text.trim() }))
                .filter(o => o.text && !/全部|選擇|請選/.test(o.text));
        });

        if (options.length === 0) {
            const rows = await parseLocalTop100Table(page, zoneLabel, '');
            rows.forEach(r => allLocalRows.push(r));
            return;
        }

        for (const opt of options) {
            await page.select('select', opt.value);
            await new Promise(r => setTimeout(r, 1000));
            const rows = await parseLocalTop100Table(page, zoneLabel, opt.text);
            scannedServers.add(`${zoneLabel}・${opt.text}`);
            allLocalRows.push(...rows);
        }
    };

    if (zoneButtons.length > 0) {
        for (const zoneName of zoneButtons) {
            await page.evaluate((z) => {
                const els = Array.from(document.querySelectorAll('a, button, div, span, li'));
                const target = els.find(el => el.textContent.trim() === z && el.offsetParent !== null);
                if (target) target.click();
            }, zoneName);
            await new Promise(r => setTimeout(r, 1500));
            await collectServersForCurrentZone(zoneName);
        }
    } else {
        await collectServersForCurrentZone('全區');
    }

    const matchedEnemies = [];
    for (const row of allLocalRows) {
        const hitClan = matchEnemyClan(row.clan, enemiesConfig);
        if (hitClan) {
            matchedEnemies.push({
                ...row,
                matchedClan: hitClan
            });
        }
    }

    return {
        scannedZonesCount: zoneButtons.length || 1,
        scannedServersCount: scannedServers.size || 1,
        totalRowsCount: allLocalRows.length,
        matchedEnemies
    };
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
    const twTime = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
    const dayOfWeek = twTime.getDay();
    const hour = twTime.getHours();

    let shouldReset = false;
    if (fs.existsSync(HISTORY_FILE)) {
        const stats = fs.statSync(HISTORY_FILE);
        const fileMtime = new Date(stats.mtime.toLocaleString("en-US", { timeZone: "Asia/Taipei" }));

        if (dayOfWeek === 3 && hour >= 18) {
            const wednesday18 = new Date(twTime);
            wednesday18.setHours(18, 0, 0, 0);
            if (fileMtime < wednesday18) {
                shouldReset = true;
                console.log('🔄 偵測到每週三 18:00 過後，自動清空上週的移民歷史紀錄以配合官方重置！');
            }
        }
    }

    if (!shouldReset && fs.existsSync(HISTORY_FILE)) {
        notifiedHistory = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    } else {
        notifiedHistory = [];
    }

    console.log('🚀 啟動瀏覽器執行任務...');
    const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const page = await browser.newPage();
    await page.goto(TARGET_URL, { waitUntil: 'networkidle2', timeout: 60000 });

    // 原功能：點擊「本週移民」並解析移民名單
    await page.evaluate(() => {
        const elements = Array.from(document.querySelectorAll('a, button, div, span'));
        const transferBtn = elements.find(el => el.textContent.trim() === '本週移民');
        if (transferBtn) transferBtn.click();
    });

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

    // 新功能：巡檢「本服百大」七區各伺服器敵盟名單
    let localEnemyScan = {
        scannedZonesCount: 0,
        scannedServersCount: 0,
        totalRowsCount: 0,
        matchedEnemies: []
    };
    try {
        localEnemyScan = await scanEnemyInLocalTop100(page, enemiesConfig);
        console.log(`⚔️ 本服百大巡檢完成：命中 ${localEnemyScan.matchedEnemies.length} 位敵盟人員。`);
    } catch (err) {
        console.error('❌ 本服百大七區巡檢失敗:', err.message);
    }

    await browser.close();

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

    // 原功能 動作 A：第一次先傳送，之後原地更新【戰情狀態看板】
    const nowUnix = Math.floor(Date.now() / 1000);
    const incomingText = incomingList.length > 0
        ? incomingList.slice(0, 15).map(item =>
            `🔴 **${item.player}** (${item.job}) ➔ 進入【${item.targetServer}】 *(原: ${item.prevServer})*`
          ).join('\n')
        : '目前監控伺服器無新增移入紀錄';

    const outgoingText = outgoingList.length > 0
        ? outgoingList.slice(0, 15).map(item =>
            `🟡 **${item.player}** (${item.job}) ➔ 離開【${item.prevServer}】前往【${item.targetServer}】`
          ).join('\n')
        : '目前監控伺服器無人員移出紀錄';

    const dashboardPayload = {
        username: "SkyNet 移民雷達",
        embeds: [
            {
                title: "📡 本週移民監控狀態看板",
                color: 5763719,
                description:
                    `📡 雷達掃描狀態：最後更新 <t:${nowUnix}:R>\n` +
                    `📊 全服總移民數：**${transfers.length}** 筆 | 監控相關：**${incomingList.length + outgoingList.length}** 筆\n` +
                    `🔍 看板限定伺服器：\`${WATCH_SERVERS.join(', ')}\`\n` +
                    `🔴移入名單 🟡移出名單`
            },
            {
                title: `🚨 移入總覽（共 ${incomingList.length} 筆）`,
                color: 15105570,
                description: incomingText
            },
            {
                title: `⚠️ 移出總覽（共 ${outgoingList.length} 筆）`,
                color: 15418782,
                description: outgoingText,
                footer: { text: "Transfer Radar 狀態看板 • 自動原地更新" },
                timestamp: new Date().toISOString()
            }
        ]
    };

    transferMessageId = await sendOrPatchMessage(transferMessageId, dashboardPayload, '戰情狀態看板');

    // 新功能 動作：第一次先傳送，之後原地更新【本服百大七區敵盟看板】
    const groupedEnemies = localEnemyScan.matchedEnemies.reduce((acc, person) => {
        const key = `${person.zone || '未知區'}｜${person.server || '未知服'}`;
        if (!acc[key]) acc[key] = [];
        acc[key].push(person);
        return acc;
    }, {});

    const enemyListText = Object.keys(groupedEnemies).length > 0
        ? Object.entries(groupedEnemies).map(([serverTitle, members]) => {
            const lines = members.map(m =>
                `⚔️ ${m.rank ? `#${m.rank} ` : ''}**${m.player}** (${m.job})｜血盟：\`${m.clan}\``
            ).join('\n');
            return `**📍 ${serverTitle} (${members.length} 人)**\n${lines}`;
        }).join('\n\n').slice(0, 3900)
        : '目前七區各伺服器百大中未發現設定的敵盟名單人員';

    const enemyLocalPayload = {
        username: "SkyNet 七區百大敵盟雷達",
        embeds: [
            {
                title: "⚔️ 本服百大七區敵盟監控看板",
                color: 15158332,
                description:
                    `📡 最後巡檢：<t:${nowUnix}:R>\n` +
                    `🗺️ 巡檢區間：**${localEnemyScan.scannedZonesCount}** 區（**${localEnemyScan.scannedServersCount}** 個伺服器）\n` +
                    `🚨 敵盟上榜人數：**${localEnemyScan.matchedEnemies.length}** 人\n` +
                    `🛡️ 敵盟清單：\`${enemiesConfig.enemyClans.join(', ') || '無'}\``
            },
            {
                title: `📋 敵盟上榜名單（共 ${localEnemyScan.matchedEnemies.length} 人）`,
                color: 15105570,
                description: enemyListText,
                footer: { text: "Local Top100 Enemy Radar • 訊息原地更新" },
                timestamp: new Date().toISOString()
            }
        ]
    };

    enemyLocalMessageId = await sendOrPatchMessage(enemyLocalMessageId, enemyLocalPayload, '本服百大七區敵盟看板');

    // 原功能 動作 B：發送【單筆新移民警報】
    if (newAlerts.length > 0) {
        console.log(`🚨 發現 ${newAlerts.length} 筆新變動！準備發送單筆警報...`);
        for (const alert of newAlerts) {
            const isIncoming = alert.alertType === 'IN';
            const embedPayload = {
                username: "天堂M 移民警報",
                embeds: [
                    {
                        title: isIncoming
                            ? `🚨 【移入警報】新玩家進入【${alert.targetServer}】`
                            : `⚠️ 【移出警報】有玩家離開【${alert.prevServer}】`,
                        color: isIncoming ? 15158332 : 3447003,
                        fields: [
                            { name: "玩家名稱", value: `**${alert.player}**`, inline: true },
                            { name: "職業", value: alert.job, inline: true },
                            { name: "動向路徑", value: `\`${alert.prevServer}\` ➔ \`${alert.targetServer}\``, inline: false },
                            { name: "原角色名稱", value: alert.prevName || "無變更", inline: true },
                            { name: "目標群組", value: alert.serverGroup, inline: true }
                        ],
                        footer: { text: "天堂M 單筆即時警報" },
                        timestamp: new Date().toISOString()
                    }
                ]
            };

            try {
                await axios.post(DISCORD_WEBHOOK_URL, embedPayload);
                console.log(`✉️ 已發送單筆警報 (${alert.alertType})：${alert.player}`);
                await new Promise(r => setTimeout(r, 1000));
            } catch (err) {
                console.error(`❌ 單筆警報發送失敗 (${alert.player}):`, err.message);
            }
        }
    } else {
        console.log('✅ 目前沒有符合條件的新移民或離開動態。');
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
