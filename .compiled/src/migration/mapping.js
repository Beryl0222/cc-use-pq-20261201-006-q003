import { digest, id, list, object, reject, unique } from "../contract.js";
export function choiceIdentity(choice) {
    // 业务身份只看核心框与背景环，不看登记标识。
    return digest({ core: choice.core, border: choice.border });
}
function ruleIdentity(layout) {
    return digest(layout.rule);
}
function readLink(value, path) {
    const row = object(value, path, ["from", "to", "choices"]);
    const choices = list(row.choices, path + ".choices", 1, 16).map((item, index) => {
        const field = `${path}.choices[${index}]`;
        const entry = object(item, field, ["from", "to"]);
        return { from: id(entry.from, field + ".from"), to: id(entry.to, field + ".to") };
    });
    // 旧侧身份必须唯一；新侧允许暂时重复，由 resolveMapping 判定为拆并并拒绝。
    unique(choices, link => link.from, path + ".choices 的旧选项");
    return {
        from: id(row.from, path + ".from"),
        to: id(row.to, path + ".to"),
        choices,
    };
}
export function readMapping(value) {
    const row = object(value, "mapping", ["id", "from", "to", "links"]);
    const fromRef = object(row.from, "mapping.from", ["id", "revision"]);
    const toRef = object(row.to, "mapping.to", ["id", "revision"]);
    const links = list(row.links, "mapping.links", 1, 64).map((item, index) => readLink(item, `mapping.links[${index}]`));
    // 旧题唯一；新题若被多条链接指向，resolveMapping 会按拆并拒绝。
    unique(links, link => link.from, "mapping.links 的旧题目");
    return {
        id: id(row.id, "mapping.id"),
        from: {
            id: id(fromRef.id, "mapping.from.id"),
            revision: Number(fromRef.revision),
        },
        to: {
            id: id(toRef.id, "mapping.to.id"),
            revision: Number(toRef.revision),
        },
        links,
    };
}
function indexQuestions(layout) {
    return new Map(layout.questions.map(question => [question.id, question]));
}
function resolveChoice(link, fromChoice, toQuestion) {
    if (!link || !toQuestion) {
        return { fromChoice, toChoice: null, status: "unmappable" };
    }
    const toChoice = toQuestion.choices.find(choice => choice.id === link.to) ?? null;
    if (!toChoice) {
        reject(`映射引用了新版式中不存在的选项 ${link.to}`);
    }
    const sameWindow = choiceIdentity(fromChoice) === choiceIdentity(toChoice);
    return {
        fromChoice,
        toChoice,
        status: sameWindow
            ? (fromChoice.id === toChoice.id ? "identical" : "renamed")
            : "window_changed",
    };
}
/**
 * 把映射解析到两个已登记版式上，并逐题、逐选项标注业务身份与窗口变化。
 * 未在映射中出现的旧题按不可迁用处理，新版多出来的题也不会自动取得证据。
 */
export function resolveMapping(from, to, mapping) {
    if (mapping.from.id !== from.id || mapping.from.revision !== from.revision
        || mapping.to.id !== to.id || mapping.to.revision !== to.revision) {
        reject("映射的版式引用与对照请求不一致");
    }
    const oldQuestions = indexQuestions(from);
    const newQuestions = indexQuestions(to);
    const ruleSame = ruleIdentity(from) === ruleIdentity(to);
    const usedNew = new Set();
    const resolved = [];
    for (const link of mapping.links) {
        const fromQuestion = oldQuestions.get(link.from);
        const toQuestion = newQuestions.get(link.to);
        if (!fromQuestion) {
            reject(`映射引用了旧版式中不存在的题目 ${link.from}`);
        }
        if (!toQuestion) {
            reject(`映射引用了新版式中不存在的题目 ${link.to}`);
        }
        if (usedNew.has(toQuestion.id)) {
            reject(`新版式题目 ${toQuestion.id} 被多个旧题映射，属于拆并，不能自动继承`);
        }
        usedNew.add(toQuestion.id);
        const choiceByFrom = new Map(link.choices.map(item => [item.from, item]));
        const linkedTo = link.choices.map(item => item.to);
        if (new Set(linkedTo).size !== linkedTo.length) {
            reject(`题目 ${toQuestion.id} 内多个旧选项指向同一新选项，属于拆并，不能自动继承`);
        }
        const choices = fromQuestion.choices.map(fromChoice => resolveChoice(choiceByFrom.get(fromChoice.id), fromChoice, toQuestion));
        const maxMarksSame = fromQuestion.maxMarks === toQuestion.maxMarks;
        const allChoicesLinked = choices.length === fromQuestion.choices.length
            && choices.every(choice => choice.toChoice !== null)
            && new Set(choices.map(choice => choice.toChoice.id)).size === toQuestion.choices.length;
        const windowChanged = choices.some(choice => choice.status === "window_changed")
            || !allChoicesLinked;
        let status;
        if (!maxMarksSame || !allChoicesLinked) {
            status = "unmappable";
        }
        else if (windowChanged) {
            status = "window_changed";
        }
        else if (!ruleSame) {
            status = "rule_changed";
        }
        else if (choices.some(choice => choice.status === "renamed") || fromQuestion.id !== toQuestion.id) {
            status = "renamed";
        }
        else {
            status = "identical";
        }
        resolved.push({ fromQuestion, toQuestion, status, choices });
    }
    // 未被排版员确认同一关系的旧题一律不可自动继承。
    for (const question of from.questions) {
        if (!mapping.links.some(link => link.from === question.id)) {
            resolved.push({
                fromQuestion: question,
                toQuestion: null,
                status: "unmappable",
                choices: question.choices.map(fromChoice => ({
                    fromChoice, toChoice: null, status: "unmappable",
                })),
            });
        }
    }
    return resolved;
}
