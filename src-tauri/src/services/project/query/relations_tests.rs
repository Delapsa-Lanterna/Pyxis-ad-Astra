use super::{ReferenceIndex, asset_references, explain_source, inspect_asset};
use crate::services::project::resources::sprites;
use crate::services::project::session::{lock_ready_session, session_handle};
use crate::services::project::test_support::project_workspace;
#[cfg(windows)]
use crate::services::project::test_support::release_workspace;
use crate::services::project::{self, PerformanceTrace};
use crate::services::project_sync::release_project_session;
#[cfg(windows)]
use crate::test_support::TestWorkspace;
use crate::test_support::{self, work_counts};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use image::ExtendedColorType;
use image::codecs::jpeg::JpegEncoder;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::slice;

const WEAPONS: &str = "data/weapons/weapon_data.csv";

fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn open(root: &Path, game: Option<&Path>) -> String {
    project::open_project_session_traced(root, game, &mut PerformanceTrace::new("relations"))
        .unwrap()
        .session_id
}

#[test]
fn explains_the_winning_row_even_when_its_field_is_missing() {
    let work = project_workspace("source_explain");
    let local = work.join("mods/local");
    write(&local, WEAPONS, "id,range\ngun\n");
    write(
        &work.join("starsector-core"),
        WEAPONS,
        "id,range\ngun,800\n",
    );
    let session = open(&local, Some(&work));
    let result = explain_source(
        &session,
        &json!({"kind":"weapon","id":"gun","field":"range"}),
    )
    .unwrap();
    assert_eq!(result["source"]["kind"], "local");
    assert_eq!(result["present"], false);
    assert_eq!(result["layers"][1]["value"], "800");
    assert!(!result.to_string().contains("source_explain"));
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn a_weapon_has_a_paired_spec_a_projectile_and_two_physical_users() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("reference_lookup");
    write(&work, WEAPONS, "id,name\ngun,Sample\n");
    write(
        &work,
        "data/weapons/gun.wpn",
        r#"{id:"gun",projectileSpecId:"shot"}"#,
    );
    write(&work, "data/weapons/proj/shot.proj", r#"{id:"shot"}"#);
    write(
        &work,
        "data/variants/wing.variant",
        r#"{variantId:"wing", hullId:"missing",
        weaponGroups:[{weapons:{left:"gun","B.C":"gun"}}],tags:["gun"]}"#,
    );
    let session = open(&work, None);
    let result = index
        .find(&session, &json!({"kind":"weapon","id":"gun"}))
        .unwrap();
    assert_eq!(result["pairs"][0]["kind"], "weaponSpec");
    assert_eq!(result["outgoing"][0]["target"]["kind"], "projectile");
    assert_eq!(result["incoming"].as_array().unwrap().len(), 2);
    let fields = result["incoming"]
        .as_array()
        .unwrap()
        .iter()
        .map(|edge| edge["field"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(fields.contains(&r#"weaponGroups[0]["weapons"]["left"]"#));
    assert!(fields.contains(&r#"weaponGroups[0]["weapons"]["B.C"]"#));
    let outbound = index
        .find(
            &session,
            &json!({"kind":"variant","id":"wing","direction":"outgoing"}),
        )
        .unwrap();
    assert_eq!(outbound["outgoing"][0]["missing"], true);
    assert_eq!(outbound["outgoing"][0]["target"]["id"], "missing");
    assert_eq!(outbound["incoming"], json!([]));
    let impact = index
        .impact(
            &session,
            &json!({"kind":"projectile","id":"shot","depth":2}),
        )
        .unwrap();
    assert_eq!(impact["affected"][0]["record"]["id"], "gun");
    assert_eq!(impact["affected"][0]["depth"], 1);
    assert_eq!(impact["affected"][1]["record"]["id"], "wing");
    assert_eq!(impact["affected"][1]["depth"], 2);
    assert_eq!(impact["total"], 2);
    assert_eq!(impact["coverage"]["java"], false);
    let page = index
        .find(
            &session,
            &json!({"kind":"weapon","id":"gun","direction":"incoming","limit":1}),
        )
        .unwrap();
    assert_eq!(page["total"], 2);
    assert_eq!(page["truncated"], true);
    assert_eq!(page["incoming"].as_array().unwrap().len(), 1);
    let handle = session_handle(&session).unwrap();
    assert!(
        lock_ready_session(&handle)
            .unwrap()
            .loaded_edit_targets
            .is_empty()
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn composition_maps_each_effective_slot_to_its_physical_index_and_owner() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("relation_layers");
    let path = "data/variants/v.variant";
    for (directory, id, weapon) in [
        ("starsector-core", "base", "c"),
        ("first", "upstream", "r"),
        ("local", "current", "l"),
    ] {
        let root = work.join(directory);
        write(&root, "mod_info.json", &json!({"id":id}).to_string());
        write(
            &root,
            path,
            &json!({"variantId":"v","hullId":"h","weaponGroups":[{"weapons":{"A.B":weapon}}]})
                .to_string(),
        );
    }
    let first = open(&work.join("first"), None);
    let session = open(&work.join("local"), Some(&work));
    project::set_reference_order(vec![first.clone(), session.clone()]).unwrap();
    project::set_reference_sources(slice::from_ref(&first)).unwrap();
    for (index, owner, weapon) in [(0, "core", "c"), (1, "reference", "r"), (2, "local", "l")] {
        let field = format!(r#"weaponGroups[{index}]["weapons"]["A.B"]"#);
        let result =
            explain_source(&session, &json!({"kind":"variant","id":"v","field":field})).unwrap();
        assert_eq!(result["source"]["kind"], owner);
        assert_eq!(result["source"]["path"], path);
        assert_eq!(
            result["physicalPath"],
            json!(["weaponGroups", "0", "weapons", "A.B"])
        );
        assert_eq!(result["value"], weapon);
        assert_eq!(result["layers"].as_array().unwrap().len(), 3);
        assert!(!result.to_string().contains("relation_layers"));
    }
    assert_eq!(
        work_counts::count("read", &work.join("starsector-core").join(path)),
        1
    );
    let local = work.join("local");
    write(
        &local,
        "mod_info.json",
        &json!({"id":"current","replace":[path]}).to_string(),
    );
    release_project_session(&session).unwrap();
    let session = open(&local, Some(&work));
    let result = explain_source(
        &session,
        &json!({"kind":"variant","id":"v","field":r#"weaponGroups[0].weapons["A.B"]"#}),
    )
    .unwrap();
    assert_eq!(result["value"], "l");
    assert_eq!(result["source"]["kind"], "local");
    assert_eq!(
        result["layers"].as_array().unwrap().last().unwrap()["replace"],
        true
    );
    project::set_reference_sources(&[]).unwrap();
    for id in [first, session] {
        release_project_session(&id).unwrap();
    }
    work.close().unwrap();
}

#[test]
fn reference_priority_is_per_author_and_impact_terminates_cycles() {
    let mut index = ReferenceIndex::default();
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("reference_priority");
    let owner = work.join("owner");
    let reference = work.join("upstream");
    let base = work.join("starsector-core");
    write(
        &owner,
        "data/variants/one.variant",
        r#"{variantId:"one",hullId:"h",weaponGroups:[{weapons:{A:"gun"}}],modules:{self:"one"}}"#,
    );
    write(&reference, "mod_info.json", r#"{id:"upstream"}"#);
    write(&reference, WEAPONS, "id,name\ngun,A\ngun,B\n");
    write(
        &reference,
        "data/weapons/gun.wpn",
        r#"{id:"gun",projectileSpecId:"shot"}"#,
    );
    write(&base, WEAPONS, "id,name\ngun,Core\n");
    write(
        &base,
        "data/weapons/proj/shot.proj",
        r#"{id:"shot",behaviorSpec:{projectileSpec:"shot"}}"#,
    );
    let session = open(&owner, Some(&work));
    let upstream = open(&reference, None);
    project::set_reference_sources(slice::from_ref(&upstream)).unwrap();
    let query = json!({"kind":"weapon","id":"gun","source":"reference:upstream"});
    let result = index.find(&session, &query).unwrap();
    assert_eq!(result["records"].as_array().unwrap().len(), 2);
    assert_eq!(result["incoming"][0]["author"]["id"], "one");
    assert_eq!(result["incoming"][0]["duplicates"], 2);
    assert_eq!(result["outgoing"][0]["target"]["source"]["kind"], "core");
    let core = index
        .find(
            &session,
            &json!({"kind":"weapon","id":"gun","source":"core"}),
        )
        .unwrap();
    assert_eq!(core["incoming"], json!([]));
    let impact = index
        .impact(
            &session,
            &json!({"kind":"projectile","id":"shot","depth":8}),
        )
        .unwrap();
    assert_eq!(impact["total"], 2);
    assert_eq!(impact["affected"][1]["record"]["id"], "one");
    project::set_reference_sources(&[]).unwrap();
    assert_eq!(
        index.find(&session, &query).unwrap_err().code(),
        "entity.source_unavailable"
    );
    for id in [upstream, session] {
        release_project_session(&id).unwrap();
    }
    work.close().unwrap();
}

#[test]
fn source_values_keep_empty_and_json_null_distinct_from_absence() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("reference_values");
    write(&work, WEAPONS, "id,range\ngun,\nrepeat,1\nrepeat,2\n");
    write(
        &work,
        "data/weapons/gun.wpn",
        r#"{id:"gun",foo:null,labels:{"0":false}}"#,
    );
    let session = open(&work, None);
    for (kind, field, present, expected) in [
        ("weapon", "range", true, json!("")),
        ("weaponSpec", "foo", true, Value::Null),
        ("weaponSpec", "labels[0]", true, json!(false)),
        ("weaponSpec", "missing", false, Value::Null),
    ] {
        let result =
            explain_source(&session, &json!({"kind":kind,"id":"gun","field":field})).unwrap();
        assert_eq!(result["present"], present);
        assert_eq!(result["value"], expected);
    }
    let repeated = explain_source(
        &session,
        &json!({"kind":"weapon","id":"repeat","field":"range"}),
    )
    .unwrap();
    assert_eq!(repeated["ambiguous"], true);
    assert!(repeated["source"].is_null());
    assert_eq!(repeated["layers"].as_array().unwrap().len(), 2);
    assert_eq!(
        index
            .find(&session, &json!({"kind":"weapon","id":"absent"}))
            .unwrap_err()
            .code(),
        "entity.not_found"
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn schema_uses_keep_dictionary_keys_entry_arrays_and_special_table_rules() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("relation_schema");
    write(
        &work,
        "data/world/factions/a.faction",
        r#"{id:"a",shipRoles:{combat:{includeDefault:true,fallback:"gone",v:1}},knownShips:{hulls:["s"],tags:["other"]}}"#,
    );
    write(
        &work,
        "data/variants/v.variant",
        r#"{variantId:"v",hullId:"s",modules:[{L:"v"},{L:"v"}]}"#,
    );
    write(
        &work,
        "data/hulls/s.ship",
        r#"{hullId:"s",builtInWeapons:{A:"gun"},builtInMods:["mod"],builtInWings:["wing"]}"#,
    );
    write(
        &work,
        "data/campaign/sim_opponents.csv",
        "variant id\nsample_wing\n",
    );
    write(&work, "data/strings/descriptions.csv", "id,type\ns,SHIP\n");
    write(
        &work,
        "data/campaign/special_items.csv",
        "id,plugin,plugin params\npart,com.fs.starfarer.api.campaign.impl.items.GenericSpecialItemPlugin,\" a, b, \"\nignored,other,a\n",
    );
    let session = open(&work, None);
    for (kind, id, expected) in [
        ("faction", "a", vec!["s", "v"]),
        ("variant", "v", vec!["s", "v", "v"]),
        ("shipSpec", "s", vec!["mod", "wing", "gun"]),
        ("simOpponent", "sample_wing", vec!["sample_wing"]),
        ("description", "s", vec!["s"]),
        ("specialItem", "part", vec!["a", "b"]),
        ("specialItem", "ignored", vec![]),
    ] {
        let result = index
            .find(
                &session,
                &json!({"kind":kind,"id":id,"direction":"outgoing"}),
            )
            .unwrap();
        let links = result["outgoing"].as_array().unwrap();
        assert_eq!(
            links
                .iter()
                .map(|link| link["target"]["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            expected,
            "{kind}"
        );
        if kind == "simOpponent" {
            assert_eq!(links[0]["target"]["kind"], "wing");
        }
        if id == "part" {
            assert_eq!(links[1]["ordinal"], 2);
        }
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn assets_resolve_authorized_physical_sources_and_preserve_missing_uses() {
    let work = project_workspace("relation_media");
    let local = work.join("mods/local");
    let path = "graphics/weapons/img.gif";
    write(
        &local,
        "data/weapons/a.wpn",
        r#"{id:"a",turretSprite:"graphics/weapons/img.gif",hardpointSprite:"graphics/weapons/missing.png",script:"graphics/weapons/img.gif"}"#,
    );
    write(
        &local,
        "data/hullmods/hull_mods.csv",
        "id,sprite\nmod,graphics/weapons/img.gif\n",
    );
    let gif = b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff\x2c\0\0\0\0\x01\0\x01\0\0\x02\x02\x44\x01\0\x3b";
    let image = work.join("starsector-core").join(path);
    fs::create_dir_all(image.parent().unwrap()).unwrap();
    fs::write(&image, gif).unwrap();
    let session = open(&local, Some(&work));
    let query = json!({"path":path});
    let result = inspect_asset(&session, &query).unwrap();
    assert_eq!(result["source"]["kind"], "core");
    assert_eq!(result["mimeType"], "image/gif");
    assert_eq!(result["bytes"], gif.len());
    assert_eq!(result["width"], 1);
    assert_eq!(result["height"], 1);
    assert!(!result.to_string().contains("relation_media"));
    assert!(result.get("contentBase64").is_none());
    let content = inspect_asset(&session, &json!({"path":path,"includeContent":true})).unwrap();
    assert_eq!(content["contentBase64"], STANDARD.encode(gif));
    assert_eq!(content["fingerprint"], result["fingerprint"]);
    assert_eq!(sprites::sprite_read_count(&image), 1);
    let uses = asset_references(&session, &query).unwrap();
    assert_eq!(uses["total"], 2);
    let absent = json!({"path":"graphics/weapons/missing.png"});
    let missing = inspect_asset(
        &session,
        &json!({"path":absent["path"],"includeContent":true}),
    )
    .unwrap();
    assert_eq!(missing["diagnostic"]["code"], "resource.missing");
    assert!(missing.get("contentBase64").is_none());
    assert_eq!(asset_references(&session, &absent).unwrap()["total"], 1);
    assert_eq!(
        inspect_asset(&session, &json!({"path":path,"source":"local"})).unwrap()["found"],
        false
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn png_dimensions_follow_the_authorized_reference_and_bad_headers_are_explicit() {
    if test_support::isolated_test() {
        return;
    }
    let work = project_workspace("relation_png");
    let owner = work.join("owner");
    let reference = work.join("reference");
    let path = "graphics/shared.png";
    write(
        &owner,
        "data/weapons/gun.wpn",
        r#"{id:"gun",turretSprite:"graphics/shared.png"}"#,
    );
    write(&reference, "mod_info.json", r#"{id:"upstream"}"#);
    write(
        &reference,
        "data/weapons/other.wpn",
        r#"{id:"other",hardpointSprite:"graphics/shared.png"}"#,
    );
    write(&reference, "graphics/bad.png", "truncated");
    // Transparent three-by-two RGBA fixture with a complete compressed image stream.
    let png: [u8; 68] = [
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6,
        0, 0, 0, 157, 116, 102, 26, 0, 0, 0, 11, 73, 68, 65, 84, 120, 156, 99, 96, 192, 5, 0, 0,
        26, 0, 1, 188, 60, 224, 65, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];
    fs::write(reference.join(path), png).unwrap();
    let session = open(&owner, None);
    let upstream = open(&reference, None);
    project::set_reference_sources(slice::from_ref(&upstream)).unwrap();
    let query = json!({"path":path,"source":"reference:upstream"});
    let mut request = query.clone();
    for content in [false, true] {
        request["includeContent"] = json!(content);
        let image = inspect_asset(&session, &request).unwrap();
        assert_eq!(
            image.get("contentBase64").and_then(Value::as_str),
            content.then(|| STANDARD.encode(png)).as_deref()
        );
        assert_eq!(image["width"], 3);
        assert_eq!(image["height"], 2);
        assert_eq!(image["bytes"], png.len());
        assert_eq!(image["source"]["modId"], "upstream");
        assert!(image["diagnostic"].is_null());
    }
    assert_eq!(sprites::sprite_read_count(&reference.join(path)), 1);
    assert_eq!(asset_references(&session, &query).unwrap()["total"], 2);
    assert_eq!(
        inspect_asset(&session, &json!({"path":"graphics/bad.png"})).unwrap()["diagnostic"]["code"],
        "resource.invalid_image"
    );
    project::set_reference_sources(&[]).unwrap();
    assert_eq!(
        inspect_asset(&session, &request).unwrap_err().code(),
        "entity.source_unavailable"
    );
    for id in [session, upstream] {
        release_project_session(&id).unwrap();
    }
    work.close().unwrap();
}

#[test]
fn inspection_reads_jpeg_headers_and_diagnoses_broken_or_mislabeled_images() {
    let work = project_workspace("relation_image_headers");
    let mut jpeg = Vec::new();
    JpegEncoder::new(&mut jpeg)
        .encode(&[64; 18], 2, 3, ExtendedColorType::Rgb8)
        .unwrap();
    for name in ["a.jpg", "b.JPEG", "mislabeled.png"] {
        fs::write(work.join(name), &jpeg).unwrap();
    }
    fs::write(work.join("short.gif"), b"GIF89a\x01\0\x02\0").unwrap();
    fs::write(work.join("empty.gif"), b"GIF87a\0\0\x02\0\0\0\0").unwrap();
    let session = open(&work, None);
    for name in ["a.jpg", "b.JPEG"] {
        let result = inspect_asset(&session, &json!({"path":name,"includeContent":true})).unwrap();
        assert_eq!(
            STANDARD
                .decode(result["contentBase64"].as_str().unwrap())
                .unwrap(),
            jpeg
        );
        assert_eq!(result["width"], 2);
        assert_eq!(result["height"], 3);
        assert_eq!(result["mimeType"], "image/jpeg");
    }
    for name in ["short.gif", "empty.gif", "mislabeled.png"] {
        let result = inspect_asset(&session, &json!({"path":name,"includeContent":true})).unwrap();
        assert!(result.get("contentBase64").is_none());
        assert_eq!(result["found"], true);
        assert_eq!(result["diagnostic"]["code"], "resource.invalid_image");
        assert!(result.get("width").is_none());
        assert!(result.get("height").is_none());
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn inspection_caps_requested_content_at_one_mebibyte_and_keeps_metadata() {
    let work = project_workspace("bounded_image");
    let mut gif = b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff\x2c\0\0\0\0\x01\0\x01\0\0\x02\x02\x44\x01\0\x3b".to_vec();
    let limit = 1024 * 1024;
    gif.resize(limit, 0);
    fs::write(work.join("limit.gif"), &gif).unwrap();
    gif.push(0);
    fs::write(work.join("large.gif"), &gif).unwrap();
    let session = open(&work, None);
    let read =
        |name: &str| inspect_asset(&session, &json!({"path":name,"includeContent":true})).unwrap();
    let allowed = read("limit.gif");
    assert_eq!(
        STANDARD
            .decode(allowed["contentBase64"].as_str().unwrap())
            .unwrap(),
        gif[..limit]
    );
    let large = read("large.gif");
    assert!(large.get("contentBase64").is_none());
    assert_eq!(large["diagnostic"]["code"], "resource.content_too_large");
    assert_eq!(large["diagnostic"]["maxBytes"], limit);
    assert_eq!(large["diagnostic"]["bytes"], gif.len());
    assert_eq!(large["width"], 1);
    assert_eq!(large["height"], 1);
    assert_eq!(large["bytes"], gif.len());
    assert!(large["fingerprint"].is_string());
    let metadata = inspect_asset(&session, &json!({"path":"large.gif"})).unwrap();
    assert!(metadata.get("diagnostic").is_none());
    assert_eq!(metadata["fingerprint"], large["fingerprint"]);
    assert_eq!(sprites::sprite_read_count(&work.join("large.gif")), 1);
    for invalid in [json!(null), json!("true"), json!(1)] {
        let request = json!({"path":"large.gif","includeContent":invalid});
        assert_eq!(
            inspect_asset(&session, &request).unwrap_err().code(),
            "entity.invalid_request"
        );
    }
    assert!(
        inspect_asset(
            &session,
            &json!({"path":"../outside.gif","includeContent":true})
        )
        .is_err()
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[cfg(windows)]
#[test]
fn inspection_and_reference_queries_reject_junctions_before_reading_media() {
    let (work, outside, _) = TestWorkspace::junction("relation_junction", "linked");
    let work = work.with_cleanup(release_workspace);
    let image = outside.join("outside.png");
    fs::write(&image, [137, 80, 78, 71]).unwrap();
    let session = open(&work, None);
    let request = json!({"path":"linked/outside.png"});
    for result in [
        inspect_asset(&session, &request),
        inspect_asset(
            &session,
            &json!({"path":request["path"],"includeContent":true}),
        ),
        asset_references(&session, &request),
    ] {
        assert_eq!(result.unwrap_err().code(), "path.link_rejected");
    }
    assert_eq!(sprites::sprite_read_count(&image), 0);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn requests_reject_malformed_paths_limits_and_directions_before_opening_a_session() {
    let mut index = ReferenceIndex::default();
    for request in [
        json!({"kind":"variant","id":"v","field":"weapons["}),
        json!({"kind":"weapon","id":"","field":"range"}),
        json!({"kind":"projectile","id":"test","field":" "}),
    ] {
        assert_eq!(
            explain_source("invalid", &request).unwrap_err().code(),
            "entity.invalid_request"
        );
    }
    for request in [
        json!({"kind":"weapon","id":"gun","limit":501}),
        json!({"kind":"weapon","id":"gun","direction":"z"}),
        json!({"kind":"weapon","id":"gun","direction":null}),
    ] {
        assert_eq!(
            index.find("invalid", &request).unwrap_err().code(),
            "entity.invalid_request"
        );
    }
    for depth in [0, 9] {
        assert_eq!(
            index
                .impact(
                    "invalid",
                    &json!({"kind":"weapon","id":"gun","depth":depth})
                )
                .unwrap_err()
                .code(),
            "entity.invalid_request"
        );
    }
    for path in [
        "../image.png",
        "../outside",
        "C:/image.png",
        "graphics/../image.png",
        "graphics/file.java",
        "",
    ] {
        let input = json!({"path":path});
        for result in [
            inspect_asset("invalid", &input),
            asset_references("invalid", &input),
        ] {
            assert!(matches!(
                result.unwrap_err().code(),
                "entity.invalid_request" | "path.invalid_relative"
            ));
        }
    }
}

#[test]
fn reference_ids_match_the_exact_physical_csv_cells() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("relation_raw_identity");
    write(&work, WEAPONS, "name,id\nA,gun\nB, gun \nC,   \n");
    write(
        &work,
        "data/variants/v.variant",
        r#"{variantId:"v",hullId:"s",weaponGroups:[{weapons:{A:"gun",B:" gun ",C:"   "}}]}"#,
    );
    let session = open(&work, None);
    let out = index
        .find(
            &session,
            &json!({"kind":"variant","id":"v","direction":"outgoing"}),
        )
        .unwrap();
    for (slot, id) in [("A", "gun"), ("B", " gun "), ("C", "   ")] {
        let field = format!(r#"weaponGroups[0]["weapons"]["{slot}"]"#);
        let edge = out["outgoing"]
            .as_array()
            .unwrap()
            .iter()
            .find(|edge| edge["field"] == field)
            .unwrap();
        assert_eq!(edge["target"]["id"], id);
        assert_eq!(edge["missing"], false);
        let query = json!({"kind":"weapon","id":id});
        let incoming = index.find(&session, &query).unwrap();
        assert_eq!(incoming["incoming"].as_array().unwrap().len(), 1);
        assert_eq!(incoming["incoming"][0]["field"], field);
        let impact = index.impact(&session, &query).unwrap();
        assert_eq!(impact["affected"][0]["field"], field);
        let source =
            explain_source(&session, &json!({"kind":"weapon","id":id,"field":"name"})).unwrap();
        assert_eq!(source["value"], slot);
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn reference_edges_cover_ship_description_and_strengthened_builtins_both_ways() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("relation_known_ids");
    write(
        &work,
        "data/strings/descriptions.csv",
        "id,type\nshared,SHIP\nshared,WEAPON\n",
    );
    write(&work, "data/hullmods/hull_mods.csv", "id,name\nbase,Base\n");
    write(
        &work,
        "data/hulls/s.ship",
        r#"{hullId:"s",descriptionId:"shared"}"#,
    );
    write(
        &work,
        "data/hulls/skins/k.skin",
        r#"{skinHullId:"k",baseHullId:"s",descriptionId:"shared"}"#,
    );
    write(
        &work,
        "data/variants/v.variant",
        r#"{variantId:"v",hullId:"s",sModdedBuiltIns:["base"],tags:["base"]}"#,
    );
    let session = open(&work, None);
    for (kind, id, field, target, goal) in [
        ("shipSpec", "s", "descriptionId", "description", "shared"),
        ("skin", "k", "descriptionId", "description", "shared"),
        ("variant", "v", "sModdedBuiltIns[0]", "hullmod", "base"),
    ] {
        let out = index
            .find(
                &session,
                &json!({"kind":kind,"id":id,"direction":"outgoing"}),
            )
            .unwrap();
        let edges = out["outgoing"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|edge| edge["field"] == field)
            .collect::<Vec<_>>();
        assert_eq!(edges.len(), 1, "{kind}: {out}");
        assert_eq!(edges[0]["target"]["id"], goal);
        assert_eq!(edges[0]["target"]["kind"], target);
        assert_eq!(edges[0]["duplicates"], 1);
        let incoming = index
            .find(
                &session,
                &json!({"kind":target,"id":goal,"direction":"incoming"}),
            )
            .unwrap();
        assert!(
            incoming["incoming"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["author"]["kind"] == kind
                    && e["author"]["id"] == id
                    && e["field"] == field)
        );
        let impact = index
            .impact(&session, &json!({"kind":target,"id":goal,"depth":1}))
            .unwrap();
        assert!(
            impact["affected"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["record"]["kind"] == kind
                    && e["record"]["id"] == id
                    && e["field"] == field)
        );
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn reference_markers_are_control_words_only_in_a_supplemental_array() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("relation_clear");
    let local = work.join("mods/local");
    let core = work.join("starsector-core");
    write(
        &local,
        "mod_info.json",
        r#"{id:"current",replace:["data/variants/replace.variant"]}"#,
    );
    for id in ["v", "literal", "replace"] {
        let path = format!("data/variants/{id}.variant");
        write(&local,&path,&json!({"variantId":id,"hullId":"s","hullMods":["core_clearArray","actual","core_clearArray"]}).to_string());
        if id != "literal" {
            write(
                &core,
                &path,
                &json!({"variantId":id,"hullId":"s","hullMods":["old"]}).to_string(),
            );
        }
    }
    write(
        &local,
        "data/hullmods/hull_mods.csv",
        "id,name\nactual,Main\ncore_clearArray,Literal\n",
    );
    let session = open(&local, Some(&work));
    for (id, fields) in [
        ("v", vec!["hullMods[2]"]),
        ("literal", vec!["hullMods[0]", "hullMods[2]"]),
        ("replace", vec!["hullMods[0]", "hullMods[2]"]),
    ] {
        let out = index
            .find(
                &session,
                &json!({"kind":"variant","id":id,"direction":"outgoing"}),
            )
            .unwrap();
        let links = out["outgoing"].as_array().unwrap();
        assert_eq!(
            links
                .iter()
                .filter(|e| e["target"]["id"] == "core_clearArray")
                .map(|e| e["field"].as_str().unwrap())
                .collect::<Vec<_>>(),
            fields
        );
        if id == "v" {
            let actual = links
                .iter()
                .find(|e| e["target"]["id"] == "actual")
                .unwrap();
            assert_eq!(actual["field"], "hullMods[1]");
            assert_eq!(actual["effectivePath"], json!(["hullMods", "0"]));
            assert_eq!(actual["active"], true);
        }
    }
    let overwritten = index
        .find(
            &session,
            &json!({"kind":"variant","id":"v","direction":"outgoing","source":"core"}),
        )
        .unwrap();
    assert!(
        overwritten["outgoing"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["target"]["id"] == "old" && e["active"] == false)
    );
    let incoming = index
        .find(
            &session,
            &json!({"kind":"hullmod","id":"core_clearArray","direction":"incoming"}),
        )
        .unwrap();
    assert_eq!(incoming["total"], 5);
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn reference_images_follow_inline_ship_and_projectile_engine_schemas() {
    let work = project_workspace("relation_inline_engines");
    let present = "graphics/glow.jpg";
    let missing = "graphics/missing.jpg";
    let mut jpeg = Vec::new();
    JpegEncoder::new(&mut jpeg)
        .encode(&[64; 18], 2, 3, ExtendedColorType::Rgb8)
        .unwrap();
    fs::create_dir_all(work.join("graphics")).unwrap();
    fs::write(work.join(present), jpeg).unwrap();
    for (path, id) in [
        ("data/hulls/s.ship", "hullId"),
        ("data/weapons/proj/p.proj", "id"),
    ] {
        let mut spec = json!({"engineSlots":[
            {"style":"CUSTOM","styleSpec":{"glowSprite":present,"glowOutline":present}},
            {"style":"CUSTOM","styleSpec":{"glowSprite":missing,"glowOutline":missing}}
        ],"script":present});
        spec[id] = json!(if id == "hullId" { "s" } else { "p" });
        if id == "hullId" {
            spec["spriteName"] = json!(present);
        }
        write(&work, path, &spec.to_string());
    }
    let session = open(&work, None);
    for (path, index, found, count) in [(present, 0, true, 5), (missing, 1, false, 4)] {
        let uses = asset_references(&session, &json!({"path":path})).unwrap();
        assert_eq!(uses["found"], found);
        assert_eq!(uses["total"], count, "{uses}");
        for kind in ["shipSpec", "projectile"] {
            for key in ["glowSprite", "glowOutline"] {
                let path = format!(r#"engineSlots[{index}]["styleSpec"]["{key}"]"#);
                assert!(uses["references"].as_array().unwrap().iter().any(
                    |item| item["author"]["kind"] == kind
                        && item["field"] == path
                        && item["missing"] == !found
                ));
            }
        }
    }
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

fn verify_reference_pages(
    input: Value,
    list: &str,
    role: &str,
    mut read: impl FnMut(&Value) -> Value,
) {
    let first = read(&input);
    assert_eq!(first["total"], 501);
    assert_eq!(first["truncated"], true);
    let head = first[list].as_array().unwrap();
    assert_eq!(head.len(), 500);
    assert!(first["nextCursor"].is_string());
    let mut second = input;
    second["cursor"] = first["nextCursor"].clone();
    let last = read(&second);
    assert_eq!(last["total"], 501);
    assert_eq!(last[list].as_array().unwrap().len(), 1);
    assert_eq!(last["truncated"], false);
    assert!(last["nextCursor"].is_null());
    for (n, row) in head
        .iter()
        .chain(last[list].as_array().unwrap())
        .enumerate()
    {
        assert_eq!(row[role]["id"], format!("group{n:03}"));
    }
}

fn write_wing_users(root: &Path) {
    let mut wings = String::from("id,variant\n");
    for n in 0..501 {
        wings.push_str(&format!("group{n:03},dense\n"));
    }
    write(root, "data/hulls/wing_data.csv", &wings);
    write(
        root,
        "data/variants/dense.variant",
        r#"{variantId:"dense",hullId:"missing"}"#,
    );
}

#[test]
fn byte_pages_reference_find_reaches_all_501_physical_users() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("query_pages_find");
    write_wing_users(&work);
    let session = open(&work, None);
    let input = json!({"kind":"variant","id":"dense","direction":"incoming","limit":500});
    verify_reference_pages(input, "incoming", "author", |args| {
        index.find(&session, args).unwrap()
    });
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_reference_impact_reaches_all_501_shortest_paths() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("query_pages_impact");
    write_wing_users(&work);
    let session = open(&work, None);
    let input = json!({"kind":"variant","id":"dense","limit":500});
    verify_reference_pages(input, "affected", "record", |args| {
        index.impact(&session, args).unwrap()
    });
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_asset_references_reaches_all_501_missing_uses() {
    let work = project_workspace("query_pages_assets");
    let mut mods = String::from("id,sprite\n");
    for n in 0..501 {
        mods.push_str(&format!("group{n:03},graphics/missing.png\n"));
    }
    write(&work, "data/hullmods/hull_mods.csv", &mods);
    let session = open(&work, None);
    let input = json!({"path":"graphics/missing.png","limit":500});
    verify_reference_pages(input, "references", "author", |args| {
        asset_references(&session, args).unwrap()
    });
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_bind_both_directions_operation_content_and_depth() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("query_pages_bind");
    write_wing_users(&work);
    let session = open(&work, None);
    let mut query = json!({"kind":"variant","id":"dense","limit":1});
    let first = index.find(&session, &query).unwrap();
    assert!(first["nextCursor"].is_string());
    assert_eq!(first["outgoing"].as_array().unwrap().len(), 1);
    assert_eq!(first["incoming"], json!([]));
    query["cursor"] = first["nextCursor"].clone();
    let next = index.find(&session, &query).unwrap();
    assert_eq!(next["incoming"][0]["author"]["id"], "group000");
    assert_eq!(next["outgoing"], json!([]));
    assert_eq!(
        index.impact(&session, &query).unwrap_err().code(),
        "entity.stale_cursor"
    );
    let mut changed = query.clone();
    changed["direction"] = json!("incoming");
    assert_eq!(
        index.find(&session, &changed).unwrap_err().code(),
        "entity.stale_cursor"
    );
    release_project_session(&session).unwrap();
    let session = open(&work, None);
    assert_eq!(index.find(&session, &query).unwrap(), next);
    release_project_session(&session).unwrap();
    write(&work, "data/hulls/wing_data.csv", "id,variant\nnew,dense\n");
    let session = open(&work, None);
    assert_eq!(
        index.find(&session, &query).unwrap_err().code(),
        "entity.stale_cursor"
    );
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_impact_keeps_depth_truncation_after_last_cursor() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("query_pages_depth");
    write(&work, WEAPONS, "id,name\ngun,Sample\n");
    for n in 0..2 {
        write(
            &work,
            &format!("data/variants/ship{n}.variant"),
            &format!(
                r#"{{variantId:"ship{n}",hullId:"h",weaponGroups:[{{weapons:{{a:"gun"}}}}]}}"#
            ),
        );
    }
    write(
        &work,
        "data/hulls/wing_data.csv",
        "id,variant\ngroup,ship0\n",
    );
    let session = open(&work, None);
    let mut args = json!({"kind":"weapon","id":"gun","depth":1,"limit":1});
    let first = index.impact(&session, &args).unwrap();
    assert_eq!(first["total"], 2);
    assert!(first["nextCursor"].is_string());
    args["cursor"] = first["nextCursor"].clone();
    let last = index.impact(&session, &args).unwrap();
    assert_eq!(last["depthLimited"], true);
    assert_eq!(last["truncated"], true);
    assert!(last["nextCursor"].is_null());
    release_project_session(&session).unwrap();
    work.close().unwrap();
}

#[test]
fn byte_pages_reject_malformed_cursors_before_reading_the_session() {
    let mut index = ReferenceIndex::default();
    for cursor in [
        json!(null),
        json!(123),
        json!("1.bad"),
        json!(format!("0.{}", "a".repeat(64))),
    ] {
        for result in [
            index.find(
                "invalid",
                &json!({"kind":"weapon","id":"gun","cursor":cursor}),
            ),
            index.impact(
                "invalid",
                &json!({"kind":"weapon","id":"gun","cursor":cursor}),
            ),
            asset_references(
                "invalid",
                &json!({"path":"graphics/img.png","cursor":cursor}),
            ),
            explain_source(
                "invalid",
                &json!({"kind":"weapon","id":"gun","field":"name","cursor":cursor}),
            ),
        ] {
            assert_eq!(result.unwrap_err().code(), "entity.invalid_request");
        }
    }
}

#[test]
fn byte_pages_count_501_slots_but_only_one_affected_variant() {
    let mut index = ReferenceIndex::default();
    let work = project_workspace("query_pages_slots");
    write(&work, WEAPONS, "id,name\ngun,Sample\n");
    let slots = (0..501)
        .map(|index| format!(r#""S{index}":"gun""#))
        .collect::<Vec<_>>()
        .join(",");
    write(
        &work,
        "data/variants/dense.variant",
        &format!(r#"{{variantId:"dense",hullId:"h",weaponGroups:[{{weapons:{{{slots}}}}}]}}"#),
    );
    let session = open(&work, None);
    let mut args = json!({"kind":"weapon","id":"gun","limit":500,"direction":"incoming"});
    let first = index.find(&session, &args).unwrap();
    args["cursor"] = first["nextCursor"].clone();
    let last = index.find(&session, &args).unwrap();
    assert_eq!(first["total"], 501);
    assert_eq!(first["incoming"].as_array().unwrap().len(), 500);
    assert_eq!(last["incoming"].as_array().unwrap().len(), 1);
    let mut fields = first["incoming"]
        .as_array()
        .unwrap()
        .iter()
        .chain(last["incoming"].as_array().unwrap())
        .map(|item| item["field"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    fields.sort();
    let mut expected = (0..501)
        .map(|n| format!(r#"weaponGroups[0]["weapons"]["S{n}"]"#))
        .collect::<Vec<_>>();
    expected.sort();
    assert_eq!(fields, expected);
    let impact = index
        .impact(&session, &json!({"kind":"weapon","id":"gun","limit":500}))
        .unwrap();
    assert_eq!(impact["total"], 1);
    assert!(impact["nextCursor"].is_null());
    release_project_session(&session).unwrap();
    work.close().unwrap();
}
