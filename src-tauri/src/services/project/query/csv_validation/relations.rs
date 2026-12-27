//! Table-specific warnings and errors are independent of scalar parsing.
use super::context::{BLUEPRINT_PLUGIN, BLUEPRINT_TAGS, INDUSTRY_PLUGIN};
use super::table::Checks;
use crate::domain::schema::{self, csv};
use crate::models::{CsvTableKey, EntityKind};
use serde_json::{Value, json};
use std::collections::HashSet;

fn number(raw: &str) -> f64 {
    // Empty cells compare as zero in the editor's advisory comparisons.
    if raw.trim().is_empty() {
        0.0
    } else {
        schema::field_number(raw).map_or(f64::NAN, |(_, value)| value)
    }
}

fn string<'a>(value: &'a Value, field: &str) -> &'a str {
    value[field].as_str().unwrap_or("")
}

pub(super) fn check(table: CsvTableKey, checks: &mut Checks<'_, '_>, spec: Option<&Value>) {
    let row = checks.row;
    let refs = checks.references;
    let yes = |field| row.text(field).eq_ignore_ascii_case("true");
    match table {
        CsvTableKey::Ships => ships(checks, spec),
        CsvTableKey::Weapons => weapons(checks, spec),
        CsvTableKey::Wings => {
            if !row.id().ends_with("_wing") {
                checks.warning("id", "wing_suffix", "联队 ID 应以 _wing 结尾。");
            }
            let variant = row.text("variant");
            if variant.is_empty() {
                return;
            }
            let Some(data) = refs.entity(EntityKind::Variant, variant) else {
                checks.missing_entity(
                    "variant",
                    "variant_missing",
                    refs.data.complete,
                    EntityKind::Variant,
                    variant,
                    "联队装配未找到。",
                );
                return;
            };
            let hull = string(data, "hullId");
            let ship = refs.entity(EntityKind::Ship, hull).or_else(|| {
                let skin = refs.entity(EntityKind::Skin, hull)?;
                if string(skin, "hullSize").is_empty() {
                    refs.entity(EntityKind::Ship, string(skin, "baseHullId"))
                } else {
                    Some(skin)
                }
            });
            if ship.is_some_and(|hull| !matches!(string(hull, "hullSize"), "" | "FIGHTER")) {
                checks.warning(
                    "variant",
                    "wing_hull",
                    "当前装配基础船体属于非战机类型，请确认联队用途。",
                );
            }
        }
        CsvTableKey::ShipSystems => {
            if yes("noDissipation") && yes("noHardDissipation") {
                checks.warning(
                    "noHardDissipation",
                    "dissipation_flags",
                    "禁止全部耗散已经覆盖硬幅能耗散限制。",
                );
            }
            if !row.text("max uses").is_empty() && number(row.text("max uses")) == 0.0 {
                checks.warning(
                    "max uses",
                    "uses_zero",
                    "基础可用次数为零，请确认脚本覆盖。",
                );
            }
        }
        CsvTableKey::Hullmods => {
            if yes("hiddenEverywhere") && (yes("unlocked") || number(row.text("base value")) > 0.0)
            {
                checks.warning(
                    "hiddenEverywhere",
                    "hidden_flags",
                    "完全隐藏与解锁、出售用途同时声明，请确认。",
                );
            }
            for key in ["desc", "sModDesc"] {
                if let Err(message) = check_format(row.text(key)) {
                    checks.problem(key, "format_invalid", true, message);
                }
            }
        }
        CsvTableKey::Industries => {
            for key in ["upgrade", "downgrade"] {
                if row.text(key) == row.id() {
                    checks.warning(key, "self_reference", "升级或降级目标指向自身。");
                }
            }
        }
        CsvTableKey::Skills => {
            if let Some(spec) = spec
                && refs
                    .data
                    .sources
                    .get(&format!(
                        "aptitudeEffect:{}",
                        string(spec, "governingAptitude")
                    ))
                    .is_some_and(|effects| effects.iter().any(|id| id == row.id()))
            {
                for key in [
                    "name",
                    "description",
                    "tier",
                    "reqPoints",
                    "reqPointsPerExtraSkill",
                ] {
                    let present = match key {
                        "name" | "description" => !row.text(key).is_empty(),
                        _ => number(row.text(key)) > 0.0,
                    };
                    if present {
                        checks.warning(
                            key,
                            "aptitude_override",
                            "类别效果技能由天赋类别定义接管此内容。",
                        );
                    }
                }
            }
        }
        CsvTableKey::SpecialItems => {
            for value in csv::list(row.text("plugin params")) {
                let (code, message) = match row.text("plugin") {
                    INDUSTRY_PLUGIN if !refs.contains("csv:industries.id", value) => (
                        "plugin_industry",
                        format!("通用物品参数中的工业 {} 未找到。", json!(value)),
                    ),
                    BLUEPRINT_PLUGIN
                        if !BLUEPRINT_TAGS
                            .iter()
                            .any(|source| refs.contains(source, value)) =>
                    {
                        (
                            "blueprint_tag",
                            format!(
                                "蓝图包标签 {} 在当前舰船、武器和联队来源中未找到。",
                                json!(value)
                            ),
                        )
                    }
                    _ => continue,
                };
                checks.warning(
                    "plugin params",
                    &format!("{code}.{}", json!(value)),
                    &message,
                );
            }
        }
        CsvTableKey::SimOpponents => {
            if row.id().ends_with("_wing") {
                checks.reference("variant id", "csv:wings.id");
            } else if refs.entity(EntityKind::Variant, row.id()).is_none() {
                checks.missing_entity(
                    "variant id",
                    "variant_missing",
                    refs.data.complete,
                    EntityKind::Variant,
                    row.id(),
                    "按当前后缀查找的舰船装配未找到。",
                );
            }
        }
        CsvTableKey::Descriptions => {
            let content = ["text1", "text2", "text3", "text4", "text5"]
                .iter()
                .any(|key| !row.text(key).is_empty());
            if row.text("type").is_empty() && content {
                checks.warning(
                    "id",
                    "description_identity",
                    "正文已有内容而身份不完整，游戏会跳过该描述。",
                );
            } else if !row.text("type").is_empty() && !content {
                checks.warning(
                    "text1",
                    "description_empty",
                    "五个正文均为空，请确认描述显示。",
                );
            }
        }
        CsvTableKey::Abilities
        | CsvTableKey::Commodities
        | CsvTableKey::Submarkets
        | CsvTableKey::MarketConditions
        | CsvTableKey::CorvusSpawnpoints => {}
    }
}

fn ships(checks: &mut Checks<'_, '_>, spec: Option<&Value>) {
    let row = checks.row;
    let hints = csv::list(row.text("hints")).collect::<HashSet<_>>();
    let has = |hint: &str| hints.contains(hint);
    for (min, max) in [("min crew", "max crew"), ("minPieces", "maxPieces")] {
        if !row.text(min).is_empty()
            && !row.text(max).is_empty()
            && number(row.text(min)) > number(row.text(max))
        {
            checks.warning(min, "range_order", &format!("{min} 大于 {max}。"));
        }
    }
    if has("WEAPONS_FRONT_TO_BACK") && has("WEAPONS_BACK_TO_FRONT") {
        checks.warning(
            "hints",
            "hint.WEAPONS_FRONT_TO_BACK.WEAPONS_BACK_TO_FRONT",
            "两种排序同时存在，游戏优先采用 WEAPONS_FRONT_TO_BACK。",
        );
    }
    if row.text("shield type") == "PHASE"
        && row.text("defense id").is_empty()
        && !matches!(row.text("system id"), "" | "phasecloak")
    {
        checks.warning(
            "system id",
            "phase_system",
            "当前相位防御配置会将系统 ID 设置为 phasecloak。",
        );
    }
    let variant = row.text("codex variant id");
    if !variant.is_empty()
        && checks
            .references
            .entity(EntityKind::Variant, variant)
            .is_none()
    {
        checks.missing_entity(
            "codex variant id",
            "codex_variant",
            false,
            EntityKind::Variant,
            variant,
            "数据百科装配引用尚未找到。",
        );
    }
    let Some(spec) = spec else {
        return;
    };
    let slots = spec["weaponSlots"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if has("PLAY_FIGHTER_OVERLOAD_SOUNDS") && spec["hullSize"] != "FIGHTER" {
        checks.warning(
            "hints",
            "hint.PLAY_FIGHTER_OVERLOAD_SOUNDS",
            "当前非战机船体默认已经播放过载声音。",
        );
    }
    if has("MISSILE_HARDPOINTS_ROTATE")
        && !slots.iter().any(|slot| {
            slot["mount"] == "HARDPOINT"
                && matches!(
                    string(slot, "type"),
                    "MISSILE" | "COMPOSITE" | "SYNERGY" | "UNIVERSAL"
                )
                && slot["angle"]
                    .as_f64()
                    .or_else(|| {
                        schema::field_number(slot["angle"].as_str()?).map(|(_, value)| value)
                    })
                    .is_some_and(|angle| angle.abs() < 90.0)
        })
    {
        checks.warning(
            "hints",
            "hint.MISSILE_HARDPOINTS_ROTATE",
            "当前船体缺少符合转动条件的导弹固定槽。",
        );
    }
    if has("INDEPENDENT_ROTATION") {
        checks.warning(
            "hints",
            "hint.INDEPENDENT_ROTATION",
            "独立旋转在父舰子模块位置更新流程生效，请确认实际模块用途。",
        );
    }
    if has("CARRIER")
        && number(row.text("fighter bays")) <= 0.0
        && !slots.iter().any(|slot| slot["type"] == "LAUNCH_BAY")
    {
        checks.warning(
            "hints",
            "hint.CARRIER",
            "当前基础甲板为零，请确认模块、船插或脚本提供的舰载机能力。",
        );
    }
}

fn weapons(checks: &mut Checks<'_, '_>, spec: Option<&Value>) {
    let row = checks.row;
    let hints = csv::list(row.text("hints")).collect::<HashSet<_>>();
    let has = |hint: &str| hints.contains(hint);
    if !row.text("min spread").is_empty()
        && !row.text("max spread").is_empty()
        && number(row.text("min spread")) > number(row.text("max spread"))
    {
        checks.warning("min spread", "spread_order", "最小散布大于最大散布。");
    }
    if has("PD_ALSO") && !has("PD") && !has("PD_ONLY") {
        checks.warning(
            "hints",
            "hint.PD_ALSO",
            "PD_ALSO 的兼用点防御行为需要相应点防御配置，请确认。",
        );
    }
    for (a, b, message) in [
        (
            "PD_ONLY",
            "PD_ALSO",
            "点防御专用条件仍限制常规舰船目标，请确认兼用用途。",
        ),
        (
            "RANGE_FROM_TARGETING_OVAL",
            "RANGE_FROM_SHIP_RADIUS",
            "AI 测距优先采用目标轮廓方式，请确认半径方式的用途。",
        ),
        (
            "GROUP_LINKED",
            "GROUP_ALTERNATING",
            "两种默认编组偏好同时存在，齐射维度会影响最终分组模式。",
        ),
        (
            "IMPORTANT",
            "NO_MANUAL_FIRE",
            "手控优先加权受到手控排除条件覆盖。",
        ),
    ] {
        if has(a) && has(b) {
            checks.warning("hints", &format!("hint.{a}.{b}"), message);
        }
    }
    let mut conservation = [
        "CONSERVE_1",
        "CONSERVE_2",
        "CONSERVE_3",
        "CONSERVE_4",
        "CONSERVE_5",
        "CONSERVE_ALL",
    ]
    .into_iter()
    .filter(|hint| has(hint));
    let conserve = conservation.next();
    if let Some(first) = conserve {
        if conservation.next().is_some() {
            checks.warning(
                "hints",
                "hint.CONSERVE_LEVELS",
                &format!("多个保留档位同时存在，游戏优先采用 {first}。"),
            );
        }
        if has("DO_NOT_CONSERVE") {
            checks.warning(
                "hints",
                "hint.DO_NOT_CONSERVE",
                "DO_NOT_CONSERVE 会跳过多项弹药保留判断。",
            );
        }
    }
    if has("SHOW_IN_CODEX") && csv::list(row.text("tags")).any(|tag| tag == "hide_in_codex") {
        checks.warning(
            "hints",
            "hint.SHOW_IN_CODEX",
            "hide_in_codex 标签先于系统武器显示条件生效。",
        );
    }
    let Some(spec) = spec else {
        return;
    };
    let beam = spec["specClass"] == "beam";
    let missile = spec["type"] == "MISSILE";
    if conserve.is_some()
        && (beam || row.text("ammo").is_empty() || number(row.text("ammo")) >= f64::from(i32::MAX))
    {
        checks.warning(
            "hints",
            "hint.CONSERVE_BRANCH",
            "保留档位计算要求使用弹药并进入实弹规格分支，请确认。",
        );
    }
    for hint in [
        "DIRECT_AIM",
        "MISSILE_SPREAD",
        "RESET_BARREL_INDEX_ON_BURST",
    ] {
        if has(hint)
            && (!missile
                || hint == "RESET_BARREL_INDEX_ON_BURST" && number(row.text("burst size")) <= 1.0)
        {
            checks.warning(
                "hints",
                &format!("hint.{hint}"),
                &format!("{hint} 的原生导弹运行条件尚未满足，请确认具体弹体 AI。"),
            );
        }
    }
    let ignored: &[&str] = if beam {
        &[
            "damage/shot",
            "energy/shot",
            "min spread",
            "max spread",
            "spread/shot",
            "spread decay/sec",
            "proj speed",
            "launch speed",
            "flight time",
            "proj hitpoints",
        ]
    } else {
        &["damage/second", "beam speed"]
    };
    for &key in ignored {
        if number(row.text(key)) > 0.0 {
            let branch = if beam { "光束" } else { "实弹" };
            checks.warning(
                key,
                "branch_field",
                &format!("当前 {branch} 读取分支使用另一组字段，请确认该值的用途。"),
            );
        }
    }
    let projectile = string(spec, "projectileSpecId");
    if !beam
        && !projectile.is_empty()
        && checks
            .references
            .entity(EntityKind::Projectile, projectile)
            .is_none()
    {
        checks.missing_entity(
            "id",
            "projectile_missing",
            checks.references.data.complete,
            EntityKind::Projectile,
            projectile,
            &format!("武器引用的弹体规格 {} 未找到。", json!(projectile)),
        );
    }
}

// The game passes ten strings to the Java formatter. Explicit indices do not
// advance the implicit counter, and '<' refers to the previously selected index.
fn check_format(mut text: &str) -> Result<(), &'static str> {
    const SYNTAX: &str = "格式占位符无法解析，文字百分号应写为 %% 。";
    const ARGUMENT: &str = "描述格式需要匹配提供的 10 个字符串参数，请核对占位符及索引。";
    let mut used = 0;
    let mut previous = 0;
    let digits = |c: char| c.is_ascii_digit();
    while let Some((_, token)) = text.split_once('%') {
        let rest = token.trim_start_matches(digits);
        let (explicit, rest) =
            if let Some(tail) = rest.strip_prefix('$').filter(|_| rest.len() != token.len()) {
                (
                    Some(
                        token[..token.len() - rest.len()]
                            .parse::<usize>()
                            .map_err(|_| ARGUMENT)?,
                    ),
                    tail,
                )
            } else {
                (None, token)
            };
        let width = rest.trim_start_matches(['-', '#', '+', ' ', '0', ',', '(', '<']);
        let flags = &rest[..rest.len() - width.len()];
        let rest = width.trim_start_matches(digits);
        let has_width = rest.len() < width.len();
        let rest = if let Some(fraction) = rest.strip_prefix('.') {
            let remaining = fraction.trim_start_matches(digits);
            if remaining.len() == fraction.len() {
                return Err(SYNTAX);
            }
            remaining
        } else {
            rest
        };
        let Some(kind) = rest.as_bytes().first().copied() else {
            return Err(SYNTAX);
        };
        if kind != b'%' && !kind.is_ascii_alphabetic() {
            return Err(SYNTAX);
        }
        text = &rest[1..];
        if matches!(kind, b'%' | b'n') {
            continue;
        }
        let position = if let Some(index) = explicit {
            index
        } else if flags.contains('<') {
            previous
        } else {
            used += 1;
            used
        };
        previous = position;
        if !(1..=10).contains(&position)
            || !b"sSbBhH".contains(&kind)
            || flags.contains(|c| !matches!(c, '-' | '<'))
            || flags.contains('-') && !has_width
        {
            return Err(ARGUMENT);
        }
    }
    Ok(())
}
