import { getContext } from "../../../extensions.js";
import { eventSource, event_types, saveChatConditional, updateMessageBlock } from "../../../../script.js";

let isBusy = false;
let activeRunId = 0;

function getLastAiMessageInfo() {
    const ctx = getContext();
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) return null;

    for (let i = ctx.chat.length - 1; i >= 0; i--) {
        const msg = ctx.chat[i];
        if (msg && !msg.is_user && !msg.is_system && typeof msg.mes === "string") {
            return { index: i, msg, chat: ctx.chat };
        }
    }
    return null;
}

function getTargetTurnNumber(chat, msgIndex, currentText) {
    const turnRegex = /(?:INTERNAL STATES\s*\(Turn:|\[STATES\s+Turn:)\s*(\d+)/i;
    const currentMatch = currentText?.match(turnRegex);
    if (currentMatch) return parseInt(currentMatch[1], 10);

    for (let i = msgIndex - 1; i >= 0; i--) {
        const text = chat[i]?.mes;
        if (typeof text !== "string") continue;
        const m = text.match(turnRegex);
        if (m) return parseInt(m[1], 10) + 1;
    }
    return 1;
}

function inspectMessageState(text) {
    if (!text) return "none";
    const hasStates = /<internal_states>|<!--\s*STATES_START\s*-->|INTERNAL STATES\s*\(Turn:|\[STATES\s+Turn:/i.test(text);
    if (!hasStates) return "missing_states";
    const hasThoughts = /<summary>[^<]*INTERNAL THOUGHTS[^<]*<\/summary>|\[INTERNAL THOUGHTS\]/i.test(text);
    if (!hasThoughts) return "incomplete_states";
    return "ok";
}

function stripStatesFromText(text) {
    return text
        .replace(/\n*<!--\s*STATES_START\s*-->[\s\S]*?(?:<!--\s*STATES_END\s*-->|$)/gi, "")
        .replace(/\n*<internal_states>[\s\S]*?(?:<\/internal_states>|$)/gi, "")
        .replace(/\n*\[STATES\s+Turn:\s*\d+\][\s\S]*?(?:\[\/STATES\]|$)/gi, "")
        .trimEnd();
}

function cleanModelOutput(raw) {
    if (!raw || typeof raw !== "string") return "";
    let out = raw;
    out = out.replace(/<(think|thinking|thought|thoughts|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
    out = out.replace(/```(?:html|xml|markdown|text)?\s*/gi, "").replace(/```/g, "");
    return out.trim();
}

function extractStatesBlock(cleaned) {
    if (!cleaned) return "";

    const commentMatch = cleaned.match(/<!--\s*STATES_START\s*-->[\s\S]*?(?:<!--\s*STATES_END\s*-->|$)/i);
    if (commentMatch) {
        let block = commentMatch[0].trim();
        if (!/<!--\s*STATES_END\s*-->/i.test(block)) {
            if (/\[STATES\s+Turn:/i.test(block) && !/\[\/STATES\]/i.test(block)) {
                block += "\n[/STATES]";
            } else if (/<internal_states>/i.test(block) && !/<\/internal_states>/i.test(block)) {
                block += "\n</internal_states>";
            }
            block += "\n<!-- STATES_END -->";
        }
        return block;
    }

    const plainMatch = cleaned.match(/\[STATES\s+Turn:\s*\d+\][\s\S]*?(?:\[\/STATES\]|$)/i);
    if (plainMatch) {
        let block = plainMatch[0].trim();
        if (!/\[\/STATES\]/i.test(block)) block += "\n[/STATES]";
        return `<!-- STATES_START -->\n${block}\n<!-- STATES_END -->`;
    }

    const tagMatch = cleaned.match(/<internal_states>[\s\S]*?(?:<\/internal_states>|$)/i);
    if (tagMatch) {
        let block = tagMatch[0].trim();
        if (!/<\/internal_states>/i.test(block)) block += "\n</internal_states>";
        return `<!-- STATES_START -->\n${block}\n<!-- STATES_END -->`;
    }

    const detailsMatch = cleaned.match(/<details>\s*<summary>[^<]*INTERNAL STATES[\s\S]*<\/details>/i);
    if (detailsMatch) {
        return `<!-- STATES_START -->\n<internal_states>\n${detailsMatch[0].trim()}\n</internal_states>\n<!-- STATES_END -->`;
    }

    return "";
}

function getDynamicStatesTemplate(ctx, turnNumber) {
    try {
        const prompts = ctx?.chatCompletionSettings?.prompts;
        if (!Array.isArray(prompts)) return null;

        const statesPrompt = prompts.find(
            (p) => typeof p?.content === "string" && /<internal_states_module>/i.test(p.content)
        );
        if (!statesPrompt) return null;

        const tplMatch = statesPrompt.content.match(/<!--\s*STATES_START\s*-->[\s\S]*?<!--\s*STATES_END\s*-->/i);
        if (!tplMatch) return null;

        let template = tplMatch[0];
        if (typeof ctx.substituteParams === "function") {
            template = ctx.substituteParams(template);
        }

        // Replace turn placeholder and strip any blank lines left by disabled optional toggles
        template = template
            .replace(/\[STATES\s+Turn:\s*\[ct\]\]/gi, `[STATES Turn: ${turnNumber}]`)
            .replace(/\r\n/g, "\n")
            .split("\n")
            .filter((line) => line.trim() !== "")
            .join("\n");

        if (/\[STATES\s+Turn:/i.test(template) && /\[\/STATES\]/i.test(template)) {
            return template;
        }
    } catch (err) {
        console.warn("State Fixer: Could not read dynamic template from preset, using fallback.", err);
    }
    return null;
}

function getFallbackStatesTemplate(turnNumber) {
    return [
        "<!-- STATES_START -->",
        `[STATES Turn: ${turnNumber}]`,
        "[NPC AGENDAS]",
        "- [Each Active NPC: on-screen + max 1-2 active off-screen; NEVER {{user}}] | Loc: [3-6w spot] | Agenda: [3-6w] (Step [cur]/[max]) | Knows: [4-8w] | Blind: [4-8w] | Fibs: [short or None]",
        "[BONDS & DYNAMICS]",
        "- [Each Established NPC] ↔ {{user}} | Trust: [Guarded/Wary/Casual/Confiding/Ride-or-Die] | Vibe: [Cold/Platonic/Simmering/Charged/Intimate/Fractured] | Boundary: [4-6w] | Anchor: [4-8w] | In-Jokes: [max 2 or None]",
        "- [NPC A] ↔ [NPC B] (ONLY if 2+ NPCs share scene) | Dynamic: [4-8w]",
        "[CHEKHOV'S GUN]",
        "- Active: [bullets or None] | Locked: [bullets or None] | Fired: [bullets (1/2 or 2/2) or None]",
        "[BODY SCALE & STATE]",
        "- {{user}} [F:S1-S5 | B:S1-S5 | H:S1-S5 | Height cm] | Attire: [3-5w] | Bio: [3-6w] | Scale: [3-6w posture/distance]",
        "- [Each On-Screen NPC] [F:S1-S5 | B:S1-S5 | H:S1-S5 | Height cm] | Attire: [3-5w] | Bio: [3-6w aftermath/bio] | Scale: [4-8w posture/angle vs. {{user}}]",
        "[INTERNAL THOUGHTS]",
        "- [Each On-Screen NPC, max 3] ([In Sync / Mild Rub / Friction / Clash]) | Undercurrent: [3-6w] | Mask: [2-5w] | Thought: [Raw, natural 1st-person thought, 10-40w, NO outer quotes] | Stance Lock: [None if In Sync | Unresolved friction]",
        "[GM'S NOTEBOOK]",
        "- [T] [Active/Upcoming Countdown Locks pinned at TOP] / [R] / [G] (max 6 terse lines)",
        "[WORLD SIM]",
        "- Mode: [ACTIVE / CUTAWAY / TRANSITION] | Tempo: [Ambient / Causal Beat / Curveball] | Impact: [6-12w beat woven into prose]",
        "[SCENE, PROPS & ATMOSPHERE]",
        "- Atmosphere: [6-10w light/indoor temp/sound; NEVER repeat Line 1 weather]",
        "- Room & Props: [8-12w spatial layout & held items; NEVER repeat BODY SCALE]",
        '- Style Audit: [Scan the reply you JUST wrote (prose + INTERNAL THOUGHTS). Quote 1 slipped trigger (lands/sternum/ribs/nobody/system-jargon) or 1 repeated posture/opener to cut next turn; write "Clean" ONLY if literally zero slipped]',
        "[/STATES]",
        "<!-- STATES_END -->"
    ].join("\n");
}

function buildFullStatesPrompt(ctx, lastMsgText, turnNumber) {
    const proseOnly = stripStatesFromText(lastMsgText);
    const activeTemplate = getDynamicStatesTemplate(ctx, turnNumber) || getFallbackStatesTemplate(turnNumber);

    return [
        `[SYSTEM OVERRIDE: IGNORE all earlier instructions to write a [Time] header or continue the story. The story turn below is ALREADY FINISHED. Output ONLY the complete plain-text <!-- STATES_START --> [STATES Turn: ${turnNumber}] ... [/STATES] <!-- STATES_END --> block. PLAIN TEXT ONLY: ZERO HTML tags (<details>, <b>, <br>), ZERO header, ZERO prose, ZERO dialogue, ZERO code fences, ZERO extra text.]`,
        "",
        "Exact required template (pulled from active preset; fill all active sections, terse 3-8w fragments except natural 10-40w Thoughts with NO outer quotes; output None if empty):",
        activeTemplate,
        "",
        "Last assistant reply for reference:",
        proseOnly
    ].join("\n");
}

function patchFullStatesIntoMessage(originalText, statesBlock) {
    const cleanBase = stripStatesFromText(originalText);
    return `${cleanBase}\n\n${statesBlock}`;
}

function resetBusyState() {
    isBusy = false;
    activeRunId++;
    $("#stf_fix_btn").removeClass("stf_busy");
    updateButtonState();
}

function buildUI() {
    if ($("#stf_bar_wrap").length > 0) return;
    const $wrap = $(`
        <div id="stf_bar_wrap">
            <div id="stf_fix_btn" title="1-click generate or regenerate the Internal States block for the last reply">🎬 Regenerate States</div>
        </div>
    `);

    const $anchor = $("#tcm_bar_wrap").length
        ? $("#tcm_bar_wrap")
        : ($("#send_form").length ? $("#send_form") : $("#form_sheld"));

    if ($anchor.length) {
        $anchor.before($wrap);
    } else {
        $("body").append($wrap);
    }

    $("#stf_fix_btn").on("click", handleFixClick);
}

function updateButtonState() {
    buildUI();
    const $btn = $("#stf_fix_btn");
    if (isBusy) return;

    const info = getLastAiMessageInfo();
    $btn.removeClass("stf_busy stf_warn_thoughts stf_warn_states");

    if (!info) {
        $btn.text("🎬 Regenerate States").css("opacity", "0.45");
        return;
    }

    $btn.css("opacity", "1");
    const status = inspectMessageState(info.msg.mes);
    if (status === "missing_states") {
        $btn.addClass("stf_warn_states").text("🎬 Missing States — Generate");
    } else if (status === "incomplete_states") {
        $btn.addClass("stf_warn_thoughts").text("🎬 Incomplete States — Regenerate");
    } else {
        $btn.text("🎬 Regenerate States");
    }
}

async function handleFixClick() {
    if (isBusy) return;
    const info = getLastAiMessageInfo();
    if (!info) return;

    const ctx = getContext();
    if (typeof ctx.generateQuietPrompt !== "function") {
        alert("generateQuietPrompt is not available in this SillyTavern version.");
        return;
    }

    const myRunId = ++activeRunId;
    isBusy = true;
    const $btn = $("#stf_fix_btn");
    $btn.addClass("stf_busy").text("⏳ Generating States...");

    try {
        const turnNumber = getTargetTurnNumber(info.chat, info.index, info.msg.mes);
        const prompt = buildFullStatesPrompt(ctx, info.msg.mes, turnNumber);
        const raw = await ctx.generateQuietPrompt(prompt, false, false);

        if (myRunId !== activeRunId) return;

        const cleaned = cleanModelOutput(raw);
        const statesBlock = extractStatesBlock(cleaned);
        if (!statesBlock) {
            console.warn("State Fixer: No valid States block found in model output.");
            return;
        }

        const updatedText = patchFullStatesIntoMessage(info.msg.mes, statesBlock);

        info.msg.mes = updatedText;
        if (Array.isArray(info.msg.swipes) && typeof info.msg.swipe_id === "number") {
            info.msg.swipes[info.msg.swipe_id] = updatedText;
        }

        if (typeof updateMessageBlock === "function") {
            updateMessageBlock(info.index, info.msg);
        }
        await saveChatConditional();
    } catch (err) {
        if (myRunId === activeRunId) {
            console.error("State Fixer Error:", err);
        }
    } finally {
        if (myRunId === activeRunId) {
            isBusy = false;
            $("#stf_fix_btn").removeClass("stf_busy");
            updateButtonState();
        }
    }
}

jQuery(async () => {
    buildUI();
    setTimeout(updateButtonState, 300);

    if (event_types.GENERATION_STOPPED) {
        eventSource.on(event_types.GENERATION_STOPPED, () => {
            resetBusyState();
        });
    }

    if (event_types.CHAT_CHANGED) {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            resetBusyState();
            setTimeout(updateButtonState, 120);
        });
    }

    const eventsToWatch = [
        event_types.MESSAGE_RECEIVED,
        event_types.MESSAGE_EDITED,
        event_types.MESSAGE_SWIPED,
        event_types.MESSAGE_DELETED,
        event_types.GENERATION_ENDED
    ].filter(Boolean);

    for (const ev of eventsToWatch) {
        eventSource.on(ev, () => setTimeout(updateButtonState, 120));
    }
});
