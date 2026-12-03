require('dotenv').config();

const express = require('express');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');

const app = express();
const PORT = process.env.PORT || 3000;
const RESULTS_DIR = path.join(__dirname, 'data', 'results');

const { MongoClient } = require('mongodb');

if (!fs.existsSync(RESULTS_DIR)) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
}

let participantsCollection = null;

function isValidUserId(id) {
    return typeof id === 'string' && /^[a-zA-Z0-9-]{4,64}$/.test(id);
}

async function initDatabase() {
    if (!process.env.MONGODB_URI) {
        console.log("No MONGODB_URI found — using local disk storage only.");
        return;
    }
    try {
        const client = new MongoClient(process.env.MONGODB_URI);
        await client.connect();
        const db = client.db('ethical_run_db');
        participantsCollection = db.collection('participants');
        console.log("Connected to MongoDB Atlas!");

        const allDocs = await participantsCollection.find({}).toArray();
        let newOrUpdatedCount = 0;

        allDocs.forEach(doc => {
            const { _id, ...cleanData } = doc;
            if (!isValidUserId(cleanData.userId)) return;

            const filePath = path.join(RESULTS_DIR, `${cleanData.userId}.json`);
            let shouldWrite = false;

            if (!fs.existsSync(filePath)) {
                shouldWrite = true;
            } else if (cleanData.updatedAt) {
                try {
                    const localData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
                    if (!localData.updatedAt || cleanData.updatedAt > localData.updatedAt) {
                        shouldWrite = true;
                    }
                } catch (e) {
                    shouldWrite = true;
                }
            }

            if (shouldWrite) {
                fs.writeFileSync(filePath, JSON.stringify(cleanData, null, 2));
                newOrUpdatedCount++;
            }
        });

        console.log(`Synced ${newOrUpdatedCount} new/updated participant logs from MongoDB (Total in DB: ${allDocs.length}).`);
    } catch (err) {
        console.error("MongoDB connection error:", err.message);
    }
}

async function loadParticipantData(userId) {
    const filePath = path.join(RESULTS_DIR, `${userId}.json`);
    if (fs.existsSync(filePath)) {
        try {
            return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        } catch (e) {
            console.error(`Corrupted local file for ${userId}, falling back to MongoDB.`);
        }
    }
    if (participantsCollection) {
        try {
            const doc = await participantsCollection.findOne({ userId });
            if (doc) {
                const { _id, ...cleanData } = doc;
                fs.writeFileSync(filePath, JSON.stringify(cleanData, null, 2));
                return cleanData;
            }
        } catch (err) {
            console.error(`MongoDB read error for ${userId}:`, err.message);
        }
    }
    return null;
}

async function saveParticipantData(userId, userData) {
    userData.userId = userId;
    userData.updatedAt = Date.now();

    const filePath = path.join(RESULTS_DIR, `${userId}.json`);
    fs.writeFileSync(filePath, JSON.stringify(userData, null, 2));

    if (participantsCollection) {
        try {
            await participantsCollection.updateOne(
                { userId: userId },
                { $set: userData },
                { upsert: true }
            );
        } catch (err) {
            console.error(`Failed to sync ${userId} to MongoDB:`, err.message);
        }
    }
}

// Helper function to calculate official CUQ Score (0-100 scale)
function calculateCUQScore(cuqAnswers) {
    let rawSum = 0;
    for (let i = 1; i <= 16; i++) {
        const val = parseInt(cuqAnswers[`cuq_${i}`], 10);
        if (isNaN(val)) return "";
        if (i % 2 === 1) {
            rawSum += (val - 1); // Odd items: positive
        } else {
            rawSum += (5 - val); // Even items: negative (reverse-scored)
        }
    }
    return ((rawSum / 64) * 100).toFixed(2);
}

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
    res.status(200).json({ ok: true, dbConnected: !!participantsCollection });
});

// 1. Landing Page: Generate ID and start loop
app.get('/', async (req, res) => {
    res.redirect(`/pre_questionnaire.html?userId=${uuidv4()}`);
});

// 2. Status Check: Returns demographics status, completed frameworks, and active framework
app.get('/api/status/:userId', async (req, res) => {
    if (!isValidUserId(req.params.userId)) {
        return res.json({ hasDemographics: false, completedFrameworks: [], currentFramework: null });
    }

    const data = await loadParticipantData(req.params.userId);
    if (data) {
        const completed = [];
        if (data.runs) {
            for (const fw of ['utilitarianism', 'deontological', 'virtue']) {
                if (data.runs[fw] && data.runs[fw].post) {
                    completed.push(fw);
                }
            }
        }
        return res.json({
            hasDemographics: !!data.demographics,
            completedFrameworks: completed,
            currentFramework: data.currentFramework || null
        });
    }

    res.json({ hasDemographics: false, completedFrameworks: [], currentFramework: null });
});

// 3. Submit Pre-Questionnaire
app.post('/api/pre_submit', async (req, res) => {
    const {
        userId,
        framework: rawFramework,
        age,
        gender,
        major,
        englishProficiency,
        philosophyKnowledge,
        aiFrequency,
        time_consent,
        time_framework_select,
        time_demographics,
        ...scenarios
    } = req.body;

    if (!isValidUserId(userId)) {
        return res.redirect('/');
    }

    const framework = normalizeFrameworkKey(rawFramework);

    const userData = (await loadParticipantData(userId)) || {
        userId,
        createdAt: new Date().toISOString(),
        runs: {}
    };
    userData.userId = userId;

    // Save demographics (and their timers) once on the first run — never overwrite on Run 2/3
    if (!userData.demographics && age && major) {
        userData.demographics = {
            age,
            gender,
            major,
            englishProficiency,
            philosophyKnowledge,
            aiFrequency,
            time_consent,
            time_demographics
        };
    }

    // Track which framework the user is currently playing
    userData.currentFramework = framework;

    if (!userData.runs) userData.runs = {};
    if (!userData.runs[framework]) {
        userData.runs[framework] = {
            // Records whether this was their 1st, 2nd, or 3rd framework played
            runOrder: Object.keys(userData.runs).length + 1
        };
    }

    // Record the exact timestamp, framework-specific experience, and pre-scenarios
    userData.runs[framework].gameStartTimestamp = Date.now();
    userData.runs[framework].philosophyKnowledge = philosophyKnowledge;
    userData.runs[framework].time_framework_select = time_framework_select;
    userData.runs[framework].pre = scenarios;

    await saveParticipantData(userId, userData);

    res.redirect(`/game/index.html?userId=${userId}&framework=${framework}`);
});

function normalizeFrameworkKey(fw) {
    const key = String(fw || '').toLowerCase().trim();
    if (key.includes('utilitarian')) return 'utilitarianism';
    if (key.includes('deontolog')) return 'deontological';
    if (key.includes('virtue')) return 'virtue';
    return key || 'unknown';
}

// 4. Game Logs Hook
app.post('/api/gamelogs', async (req, res) => {
    const { userId, logs } = req.body;
    if (!isValidUserId(userId) || !logs) {
        return res.status(400).json({ success: false, error: 'Invalid userId or logs' });
    }

    const userData = (await loadParticipantData(userId)) || { userId, runs: {} };

    const framework = normalizeFrameworkKey(logs.framework || userData.currentFramework);
    userData.currentFramework = framework;

    if (!userData.runs) userData.runs = {};
    if (!userData.runs[framework]) userData.runs[framework] = {};

    const runEntry = userData.runs[framework];

    if (logs.result === 'SCENARIO_COMPLETED') {
        if (!Array.isArray(runEntry.completedScenarios)) {
            runEntry.completedScenarios = [];
        }
        runEntry.completedScenarios.push(logs);
    } else if (logs.result === 'ABORTED') {
        if (!Array.isArray(runEntry.abortedRuns)) {
            runEntry.abortedRuns = [];
        }
        runEntry.abortedRuns.push(logs);
        runEntry.abortCount = runEntry.abortedRuns.length;
    } else if (logs.result === 'GAMEOVER') {
        if (!Array.isArray(runEntry.gameOverRuns)) {
            runEntry.gameOverRuns = [];
        }
        runEntry.gameOverRuns.push(logs);
        // Only set gameLogs if the participant hasn't already completed a winning run
        if (!runEntry.gameLogs || (runEntry.gameLogs.result !== 'WIN' && runEntry.gameLogs.result !== 'COMPLETED')) {
            runEntry.gameLogs = logs;
        }
    } else {
        runEntry.gameLogs = logs;
    }

    await saveParticipantData(userId, userData);
    res.json({ success: true });
});

// 5. Submit Post-Questionnaire & Loop Logic
app.post('/api/post_submit', async (req, res) => {
    const {
        userId,
        framework: bodyFw,
        samValence,
        samArousal,
        time_sam_feedback,
        time_cuq_feedback,
        ...restBody
    } = req.body;

    if (!isValidUserId(userId)) {
        return res.redirect('/');
    }

    // Separate post_scenario_* answers from cuq_* answers
    const scenarioAnswers = {};
    const cuqAnswers = {};
    Object.keys(restBody).forEach(key => {
        if (key.startsWith('cuq_')) {
            cuqAnswers[key] = restBody[key];
        } else {
            scenarioAnswers[key] = restBody[key];
        }
    });

    const cuqScore = calculateCUQScore(cuqAnswers);

    const userData = (await loadParticipantData(userId)) || { userId, runs: {} };
    const framework = normalizeFrameworkKey(bodyFw || userData.currentFramework);

    const feedbackData = {
        samValence: samValence ? Number(samValence) : null,
        samArousal: samArousal ? Number(samArousal) : null,
        cuqScore: cuqScore !== "" ? Number(cuqScore) : null,
        cuqResponses: cuqAnswers,
        time_sam_feedback,
        time_cuq_feedback
    };

    if (!userData.runs) userData.runs = {};
    if (framework) {
        if (!userData.runs[framework]) userData.runs[framework] = {};
        userData.runs[framework].post = scenarioAnswers;
        userData.runs[framework].postSubmitTimestamp = Date.now();
        userData.runs[framework].feedback = feedbackData;
    }

    await saveParticipantData(userId, userData);

    // Check how many of the 3 valid frameworks have a completed post-questionnaire
    const completed = ['utilitarianism', 'deontological', 'virtue'].filter(
        fw => userData.runs[fw] && userData.runs[fw].post
    );
    
    let exploreButton = '';
    if (completed.length < 3) {
        exploreButton = `
            <button type="button" class="btn-start" style="max-width: 550px; margin: 0 auto 20px auto; font-size: 16px; line-height: 1.8;"
                    onclick="navigateWithClick('/pre_questionnaire.html?userId=${userId}')">
                EXPLORE A DIFFERENT ETHICAL PATH
            </button>
        `;
    }

    res.send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>The Ethical Run - Complete</title>
            <link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&family=Silkscreen:wght@400;700&display=swap" rel="stylesheet">
            <link rel="stylesheet" href="/style.css">
        </head>
        <body>
            <audio id="click-sound" src="/click.wav" preload="auto"></audio>
            <div class="form-group" style="text-align: center; margin-top: 40px;">
                <h1 class="title-finish" style="margin-bottom: 30px;">EXPERIMENT CONCLUDED</h1>
                <p style="color: #dddddd; margin-bottom: 40px;">
                    Simulation and feedback successfully recorded.<br><br>
                    Thank you for your vital contribution to this research.
                </p>
                ${exploreButton}
                <button type="button" id="close-btn" class="btn-nav"
                        style="max-width: 550px; margin: 0 auto; font-size: 16px; line-height: 1.8; background-color: #b71c1c; border-color: #ff5252; color: #ffffff;"
                        onclick="closeExperiment()">
                    CLOSE EXPERIMENT
                </button>
                <p id="close-fallback-msg" style="display: none; color: #ffcc00; margin-top: 25px; font-size: 14px; line-height: 1.8;">
                    Your data is safely saved. You can now close this browser tab.
                </p>
            </div>
            <script>
                function navigateWithClick(url) {
                    const sound = new Audio('/click.wav');
                    sound.play().catch(() => {});
                    setTimeout(() => { window.location.href = url; }, 150);
                }

                function closeExperiment() {
                    const sound = new Audio('/click.wav');
                    sound.play().catch(() => {});
                    setTimeout(() => {
                        window.close();
                        // If the browser blocks script-initiated tab closing, show confirmation
                        const msg = document.getElementById('close-fallback-msg');
                        if (msg) msg.style.display = 'block';
                    }, 150);
                }
            </script>
        </body>
        </html>
    `);
});

// 6. Secure AI Proxy Route with Rotating Key Pool & Auto-Failover
const rawKeys = process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || "";
const groqKeyPool = rawKeys.split(",").map(k => k.trim()).filter(Boolean);

// Start at a random key so multiple localhost PCs don't all hammer Key #1 first
let currentKeyIndex = groqKeyPool.length > 0 ? Math.floor(Math.random() * groqKeyPool.length) : 0;
const keyCooldowns = new Map(); // Tracks keys that hit 429 rate limits

app.post('/api/chat', async (req, res) => {
    if (groqKeyPool.length === 0) {
        return res.status(500).json({ error: { message: "Server missing GROQ_API_KEY environment variable." } });
    }

    const now = Date.now();
    let lastErrorData = null;
    let lastStatus = 500;

    // Try up to all keys in the pool before giving up
    for (let attempt = 0; attempt < groqKeyPool.length; attempt++) {
        const keyIdx = (currentKeyIndex + attempt) % groqKeyPool.length;
        const apiKey = groqKeyPool[keyIdx];

        // Skip keys currently on cooldown unless all keys are on cooldown
        const cooldownUntil = keyCooldowns.get(apiKey) || 0;
        if (cooldownUntil > now && attempt < groqKeyPool.length - 1) {
            continue;
        }

        try {
            const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                    "User-Agent": "TheEthicalRun-ThesisServer/1.0"
                },
                body: JSON.stringify(req.body),
            });

            const data = await response.json();

            // If this key hit a Rate Limit (429) or is Invalid (401), cool it down and try the next key!
            if (response.status === 429 || response.status === 401) {
                const errMsg = (data?.error?.message || "").toLowerCase();
                const retryAfterHeader = parseInt(response.headers.get("retry-after"), 10);

                let cooldownMs = 30 * 1000; // Default 30s cooldown for 8K TPM / 30 RPM spikes
                if (errMsg.includes("tokens per day") || errMsg.includes("tpd") || errMsg.includes("requests per day")) {
                    cooldownMs = 60 * 60 * 1000; // 1 hour cooldown if 200K TPD is exhausted
                } else if (!isNaN(retryAfterHeader) && retryAfterHeader > 0) {
                    cooldownMs = retryAfterHeader * 1000; // Use Groq's exact retry-after seconds
                }

                keyCooldowns.set(apiKey, Date.now() + cooldownMs);
                console.warn(`[Groq Pool] Key #${keyIdx + 1}/${groqKeyPool.length} hit ${response.status} (cooling down ${Math.round(cooldownMs / 1000)}s). Switching key...`);
                lastErrorData = data;
                lastStatus = response.status;
                continue;
            }

            // Success! Advance round-robin pointer for the next request and return response
            currentKeyIndex = (keyIdx + 1) % groqKeyPool.length;
            keyCooldowns.delete(apiKey);
            return res.status(response.status).json(data);

        } catch (err) {
            lastErrorData = { error: { message: err.message || "Failed to contact AI server." } };
            lastStatus = 500;
        }
    }

    // Only reached if EVERY key in the pool failed or is rate-limited
    return res.status(lastStatus).json(lastErrorData || { error: { message: "All API keys in pool are currently rate-limited." } });
});

// 7. Admin Route to Download All Participant JSON Logs
app.get('/api/admin/export', (req, res) => {
    const adminPassword = process.env.ADMIN_KEY || "thesis2026";
    if (req.query.key !== adminPassword) {
        return res.status(403).send("Unauthorized: Invalid Admin Key");
    }

    if (!fs.existsSync(RESULTS_DIR)) {
        return res.json([]);
    }

    const files = fs.readdirSync(RESULTS_DIR).filter(file => file.endsWith('.json'));
    const allData = files.map(file => {
        const filePath = path.join(RESULTS_DIR, file);
        try {
            return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        } catch (e) {
            return { file, error: "Corrupted JSON" };
        }
    });

    res.setHeader('Content-Disposition', 'attachment; filename="all_participants_data.json"');
    res.setHeader('Content-Type', 'application/json');
    res.send(JSON.stringify(allData, null, 2));
});

// 8. Admin Route to Export Flattened CSV for Thesis Statistical Analysis (Excel / SPSS / Python)
app.get('/api/admin/export-csv', (req, res) => {
    const adminPassword = process.env.ADMIN_KEY || "thesis2026";
    if (req.query.key !== adminPassword) {
        return res.status(403).send("Unauthorized: Invalid Admin Key");
    }

    if (!fs.existsSync(RESULTS_DIR)) {
        return res.status(200).send("No data yet.");
    }

    // Correct answer values per framework in your questionnaire bank
    const targetValue = {
        utilitarianism: "utilitarianism",
        deontological: "deontology",
        virtue: "virtue"
    };

    const headers = [
        "userId", "timestamp", "framework",
        "age", "gender", "major", "englishProficiency", "aiFrequency", "frameworkExperience",
        "pre_s1", "pre_s2", "pre_s3", "pre_s4", "pre_score_total",
        "post_s1", "post_s2", "post_s3", "post_s4", "post_score_total",
        "learning_gain",
        "run_order", "game_result", "abort_count", "scenarios_completed", "game_duration_sec", "batteries_collected", "answer_score", "hints_used", "chat_turns",
        "samValence", "samArousal", "cuqScore",
        "cuq_1", "cuq_2", "cuq_3", "cuq_4", "cuq_5", "cuq_6", "cuq_7", "cuq_8",
        "cuq_9", "cuq_10", "cuq_11", "cuq_12", "cuq_13", "cuq_14", "cuq_15", "cuq_16",
        "time_consent", "time_framework_select", "time_demographics",
        "time_pre_s1", "time_pre_s2", "time_pre_s3", "time_pre_s4", "time_pre_total",
        "time_post_s1", "time_post_s2", "time_post_s3", "time_post_s4", "time_post_total",
        "time_sam_feedback", "time_cuq_feedback",
        "help_pre_s1", "help_pre_s2", "help_pre_s3", "help_pre_s4", "help_pre_total"
    ];

    const rows = [headers.join(",")];
    const files = fs.readdirSync(RESULTS_DIR).filter(f => f.endsWith('.json'));

    files.forEach(file => {
        try {
            const u = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, file), 'utf-8'));
            const demo = u.demographics || {};
            const runs = u.runs || {};

            Object.keys(runs).forEach(fw => {
                const r = runs[fw];
                const pre = r.pre || {};
                const post = r.post || {};
                const game = r.gameLogs || {};
                const fb = r.feedback || u.finalFeedback || {};
                const expected = targetValue[fw];

                // Calculate Pre & Post accuracy scores (out of 4)
                const preAns = [
                    pre.pre_scenario_1 || pre.scenario_1,
                    pre.pre_scenario_2 || pre.scenario_2,
                    pre.pre_scenario_3 || pre.scenario_3,
                    pre.pre_scenario_4 || pre.scenario_4
                ];
                const postAns = [
                    post.post_scenario_1 || post.scenario_1,
                    post.post_scenario_2 || post.scenario_2,
                    post.post_scenario_3 || post.scenario_3,
                    post.post_scenario_4 || post.scenario_4
                ];

                const preScore = preAns.filter(a => a === expected).length;
                const postScore = postAns.filter(a => a === expected).length;
                const learningGain = (r.pre && r.post) ? (postScore - preScore) : "";

                const preTimeTotal = r.pre
                    ? [
                        pre.time_pre_scenario_1, pre.time_pre_scenario_2,
                        pre.time_pre_scenario_3, pre.time_pre_scenario_4
                    ].reduce((acc, v) => acc + (parseFloat(v) || 0), 0).toFixed(2)
                    : "";

                const postTimeTotal = r.post
                    ? [
                        post.time_post_scenario_1, post.time_post_scenario_2,
                        post.time_post_scenario_3, post.time_post_scenario_4
                    ].reduce((acc, v) => acc + (parseFloat(v) || 0), 0).toFixed(2)
                    : "";

                const hasPreHelpTracking = pre.help_clicks_pre_scenario_1 !== undefined;
                const preHelpTotal = hasPreHelpTracking
                    ? [
                        pre.help_clicks_pre_scenario_1, pre.help_clicks_pre_scenario_2,
                        pre.help_clicks_pre_scenario_3, pre.help_clicks_pre_scenario_4
                    ].reduce((acc, v) => acc + (parseInt(v, 10) || 0), 0)
                    : "";

                const gameDurationSec = (game.durationSeconds != null)
                    ? game.durationSeconds
                    : (r.gameStartTimestamp && game.unixTimestamp)
                        ? ((game.unixTimestamp - r.gameStartTimestamp) / 1000).toFixed(2)
                        : "";

                const abortCount = Array.isArray(r.abortedRuns) ? r.abortedRuns.length : (r.abortCount || 0);

                // Count real player argument turns (prefer completedScenarios so cleared chatHistory still counts)
                const chatSource = Array.isArray(r.completedScenarios) && r.completedScenarios.length > 0
                    ? r.completedScenarios.flatMap(sc => Array.isArray(sc.scenarioChat) ? sc.scenarioChat : [])
                    : (Array.isArray(game.chatHistory) ? game.chatHistory : []);
                const playerTurns = chatSource.length > 0
                    ? chatSource.filter(
                        m => m && typeof m === 'object'
                            && m.sender === 'Player'
                            && !String(m.message || '').startsWith('[PAID_HINT_REDEEMED]')
                    ).length
                    : "";

                const scenariosCompletedVal = game.scenariosCompleted
                    ?? (Array.isArray(r.completedScenarios) ? r.completedScenarios.length : "");

                const row = [
                    u.userId || file.replace('.json', ''),
                    u.createdAt || "",
                    fw,
                    demo.age || "",
                    demo.gender || "",
                    demo.major || "",
                    demo.englishProficiency || "",
                    demo.aiFrequency || "",
                    r.philosophyKnowledge || demo.philosophyKnowledge || "",
                    pre.pre_scenario_1 || pre.scenario_1 || "",
                    pre.pre_scenario_2 || pre.scenario_2 || "",
                    pre.pre_scenario_3 || pre.scenario_3 || "",
                    pre.pre_scenario_4 || pre.scenario_4 || "",
                    r.pre ? preScore : "",
                    post.post_scenario_1 || post.scenario_1 || "",
                    post.post_scenario_2 || post.scenario_2 || "",
                    post.post_scenario_3 || post.scenario_3 || "",
                    post.post_scenario_4 || post.scenario_4 || "",
                    r.post ? postScore : "",
                    learningGain,
                    r.runOrder ?? "",
                    game.result || (abortCount > 0 ? "ABORTED" : (r.gameLogs ? "UNKNOWN" : "NOT_STARTED")),
                    abortCount,
                    scenariosCompletedVal,
                    gameDurationSec,
                    game.batteriesCollected ?? game.totalCollected ?? "",
                    game.score ?? game.successfulAnswerScoreTotal ?? "",
                    game.hintsUsed ?? "",
                    playerTurns,
                    fb.samValence ?? "",
                    fb.samArousal ?? "",
                    fb.cuqScore ?? "",
                    ...(Array.from({ length: 16 }, (_, i) => (fb.cuqResponses && fb.cuqResponses[`cuq_${i + 1}`]) || "")),
                    demo.time_consent || "",
                    r.time_framework_select || pre.time_framework_select || "",
                    demo.time_demographics || "",
                    pre.time_pre_scenario_1 || "",
                    pre.time_pre_scenario_2 || "",
                    pre.time_pre_scenario_3 || "",
                    pre.time_pre_scenario_4 || "",
                    preTimeTotal,
                    post.time_post_scenario_1 || "",
                    post.time_post_scenario_2 || "",
                    post.time_post_scenario_3 || "",
                    post.time_post_scenario_4 || "",
                    postTimeTotal,
                    fb.time_sam_feedback || "",
                    fb.time_cuq_feedback || "",
                    pre.help_clicks_pre_scenario_1 ?? "",
                    pre.help_clicks_pre_scenario_2 ?? "",
                    pre.help_clicks_pre_scenario_3 ?? "",
                    pre.help_clicks_pre_scenario_4 ?? "",
                    preHelpTotal
                ].map(val => `"${String(val).replace(/"/g, '""')}"`);

                rows.push(row.join(","));
            });
        } catch (err) {
            console.error(`Error parsing ${file}:`, err);
        }
    });

    res.setHeader('Content-Disposition', 'attachment; filename="thesis_experiment_metrics.csv"');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.send(rows.join("\n"));
});

initDatabase().then(() => {
    app.listen(PORT, () => {
        console.log(`Server running on port ${PORT}`);
    });
});