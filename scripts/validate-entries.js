#!/usr/bin/env node
/* =====================================================================
   PLANESDB DATABASE — ENTRY VALIDATOR
   ---------------------------------------------------------------------
   Runs on every pull request. Contributors cannot preview their change
   (the site generator lives in a separate repository), so this is the
   feedback they get instead - and it therefore has to check the things
   that would otherwise break the build AFTER a merge, and say clearly
   what to do about each one.

   Most rules here mirror one in the site's build.js. If a rule changes
   there, change it here too, or a contributor gets a green tick on
   something that then fails to build. A few are stricter than the build and
   exist to keep entries consistent: the date style, "condition" being
   required, and the warning about entries with a single source.

   Usage:
     node scripts/validate-entries.js
   Exits non-zero if anything is wrong.
   ===================================================================== */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const AIRCRAFT = path.join(ROOT, "aircraft");
const OPERATORS = path.join(ROOT, "operators");

const DOMAIN_CATEGORIES = ["military", "civilian"];
const VALID_STATUSES = ["In Service", "In Development", "Cancelled", "Retired"];

/* "condition" - the highest state any example of the type is in, best
   first. Keep in step with VALID_CONDITIONS in the site's build.js. */
const VALID_CONDITIONS = [
  "Operational - Military / Government",
  "Operational - Commercial",
  "Operational - Private",
  "Airworthy - Test & Training",
  "Airworthy - Airshow Displays",
  "Preserved - Static Display",
  "Stored",
  "Scrapped",
  "Destroyed - Crash",
  "Destroyed - Combat",
  "Destroyed - Fire",
  "Flight Testing",
  "Early Stages",
  "Unknown"
];

/* Status and condition have to agree:
     In Service      -> an Operational condition only
     Retired         -> anything EXCEPT Operational
     Cancelled       -> anything EXCEPT Operational
     In Development  -> "Flight Testing" or "Early Stages" only, and those
                        two are for this status only
   A retired type that a few residual operators still fly is "Retired"
   by the status rule in the templates, and its condition then describes
   the survivors outside mainstream service. Returns an error message, or
   "" when the pair is fine. */
function conditionStatusClash(status, condition) {
  if (!condition) return "";
  const operational = condition.indexOf("Operational") === 0;
  const development = condition === "Flight Testing" || condition === "Early Stages";
  if ((status === "In Development") !== development) {
    return 'status is "' + status + '" but "condition" is "' + condition + '". "Flight Testing" and "Early Stages" go with the status "In Development", and nothing else does.';
  }
  if (status === "In Service" && !operational) {
    return 'status is "In Service" but "condition" is "' + condition + '". An in-service type must have one of the Operational conditions - if none are still in service, the status should be "Retired".';
  }
  if ((status === "Retired" || status === "Cancelled") && operational) {
    return 'status is "' + status + '" but "condition" is "' + condition + '". A ' + status.toLowerCase() + ' type cannot be Operational - either the status should be "In Service", or the condition should describe the survivors (Airworthy, Preserved, Stored and so on).';
  }
  return "";
}


/* Field names that no longer render anything. An entry copied from an old
   example still carries them and the content quietly goes nowhere - so these
   are worth saying out loud, but they do NOT break a build, and failing a
   contributor's pull request over one would be wrong.

   Note what is NOT in this list: "seedNews" is still live. It is the News
   tab's per-aircraft fallback when there are no fresh stories, it is read by
   build.js, and 56 entries rely on it. It was dropped from the TEMPLATES,
   which is a different thing from being dropped from the schema. */
const STALE_FIELDS = {
  notableIncidentsAndHistory: 'renamed - "accidentsAndIncidents" is the field that renders',
  id: "no longer used - an entry's id is its filename",
  slug: "no longer used - the slug is derived from the filename",
};

let errors = [];
let warnings = [];

function err(file, msg) { errors.push({ file, msg }); }
function warn(file, msg) { warnings.push({ file, msg }); }

/* Dates in text are written "4th November 2026". Catches the other ways
   people write them: "4 November", "November 4, 2026" and "4 Nov 2026".
   Left alone: titles of sources, which should match the original, changelog
   lines, and the machine-read date fields. */
const MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December";
const DAY = "(?:3[01]|[12]\\d|[1-9])";
const WRONG_DATES = [
  new RegExp("(?<![\\w,.$/:£€-])" + DAY + "(?:\\s?[-–]\\s?" + DAY + "| and " + DAY + ")? (?:" + MONTHS + ")\\b", "g"),
  new RegExp("\\b(?:" + MONTHS + ") " + DAY + ", \\d{4}\\b", "g"),
  new RegExp("(?<![\\w,.$/:£€-])" + DAY + " (?:Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\\b\\.? \\d{4}\\b", "g")
];
const DATE_SKIP_TOP = ["references", "furtherReading", "changelog", "seedNews", "lastUpdated"];
const DATE_SKIP_KEYS = ["url", "source", "id", "date", "logo", "publisher", "serviceEntryDate"];

function findWrongDates(node, trail, top) {
  if (typeof node === "string") {
    return WRONG_DATES.reduce((all, re) => all.concat(node.match(re) || []), [])
      .map((d) => trail + ' ("' + d + '")');
  }
  if (!node || typeof node !== "object") return [];
  let found = [];
  for (const k of Object.keys(node)) {
    if (k.startsWith("_") || (top && DATE_SKIP_TOP.indexOf(k) !== -1) || DATE_SKIP_KEYS.indexOf(k) !== -1) continue;
    found = found.concat(findWrongDates(node[k], Array.isArray(node) ? trail + "[" + k + "]" : (trail ? trail + "." + k : k), false));
  }
  return found;
}

function checkDates(rel, entry) {
  const wrong = findWrongDates(entry, "", true);
  if (!wrong.length) return;
  err(rel, 'Dates in text need the "4th November 2026" style - the day first, with st, nd, rd or th. Found: ' +
    wrong.slice(0, 5).join(", ") + (wrong.length > 5 ? " (and " + (wrong.length - 5) + " more)" : "") + ".");
}

/* Different pages cited, across references and further reading. */
function countSources(plane) {
  const urls = [].concat(plane.references || [], plane.furtherReading || [])
    .map((r) => String((r && r.url) || "").trim().toLowerCase().replace(/[#?].*$/, "").replace(/\/+$/, ""))
    .filter(Boolean);
  return new Set(urls).size;
}

function validCategorySlugs() {
  const f = path.join(ROOT, "categories.json");
  if (!fs.existsSync(f)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(f, "utf8"));
    const list = Array.isArray(raw) ? raw : (raw.categories || []);
    return list.map((c) => (typeof c === "string" ? c : c.slug)).filter(Boolean);
  } catch (e) { return null; }
}

/* Any key beginning with "_" is documentation from the template and must be
   stripped before an entry is real. Checked at every depth, because the
   per-field comments sit inside nested objects too. */
function findUnderscoreKeys(node, trail) {
  let found = [];
  if (Array.isArray(node)) {
    node.forEach((v, i) => { found = found.concat(findUnderscoreKeys(v, trail + "[" + i + "]")); });
  } else if (node && typeof node === "object") {
    for (const k of Object.keys(node)) {
      if (k.startsWith("_")) found.push(trail ? trail + "." + k : k);
      else found = found.concat(findUnderscoreKeys(node[k], trail ? trail + "." + k : k));
    }
  }
  return found;
}

function checkAircraft(filename, validSlugs) {
  const rel = "aircraft/" + filename;
  const full = path.join(AIRCRAFT, filename);

  if (!/^[a-z0-9]+(-[a-z0-9]+)*\.json$/.test(filename)) {
    err(rel, 'Not a valid filename. It becomes the page URL, so it must be lowercase ' +
      'letters, digits and single hyphens only - e.g. "general-dynamics-f16-fighting-falcon.json". ' +
      'Rename the file.');
    return;
  }

  let plane;
  try {
    plane = JSON.parse(fs.readFileSync(full, "utf8"));
  } catch (e) {
    err(rel, "Not valid JSON: " + e.message +
      "  (a trailing comma or an unmatched bracket is nearly always the cause)");
    return;
  }

  const stray = findUnderscoreKeys(plane, "");
  if (stray.length) {
    err(rel, "Still contains template documentation lines, which are not part of the " +
      "schema and must be deleted: " + stray.slice(0, 6).join(", ") +
      (stray.length > 6 ? " (and " + (stray.length - 6) + " more)" : ""));
  }

  for (const [field, why] of Object.entries(STALE_FIELDS)) {
    if (field in plane) warn(rel, 'Has "' + field + '", which ' + why + ". Nothing breaks, but that content is not being shown.");
  }

  if (!plane.name) err(rel, 'Missing "name".');

  if (!plane.category) {
    err(rel, 'Missing "category". It is the entry\'s domain and must be exactly one of: ' +
      DOMAIN_CATEGORIES.join(", ") + ".");
  } else if (DOMAIN_CATEGORIES.indexOf(plane.category) === -1) {
    err(rel, '"category" is ' + JSON.stringify(plane.category) + '. It is the entry\'s ' +
      'DOMAIN and must be exactly one of: ' + DOMAIN_CATEGORIES.join(", ") +
      '. A type like "helicopters" or "bombers" is not a domain - put it in the ' +
      '"categories" list instead, where it becomes an extra filter chip.');
  }

  if (validSlugs) {
    const listed = (plane.categories || [])
      .map((s) => String(s).trim())
      .filter((s) => s && !s.startsWith("//"));
    for (const slug of listed) {
      if (validSlugs.indexOf(slug) === -1) {
        err(rel, 'Uses the category "' + slug + '", which is not in categories.json, so it ' +
          'matches no filter chip and would render nowhere.');
      }
    }
  }

  if (plane.status && VALID_STATUSES.indexOf(plane.status) === -1) {
    err(rel, '"status" is ' + JSON.stringify(plane.status) + '. It must be exactly one of: ' +
      VALID_STATUSES.join(", ") + ' - capitalisation included. An unrecognised status ' +
      'renders the wrong pill on the live page.');
  }

  if (plane.condition !== undefined && plane.condition !== null &&
      VALID_CONDITIONS.indexOf(plane.condition) === -1) {
    err(rel, '"condition" is ' + JSON.stringify(plane.condition) + '. It must be exactly one of: ' +
      VALID_CONDITIONS.join(", ") + ' - spaced hyphen and capitalisation included.');
  }

  if (!plane.condition) {
    err(rel, 'Missing "condition". Every aircraft needs one, and it must be exactly one of: ' +
      VALID_CONDITIONS.join(", ") + ". The _condition note in the templates explains how to choose.");
  }

  {
    const clash = conditionStatusClash(plane.status, plane.condition);
    if (clash) err(rel, clash);
  }

  // build.js stops the whole site build on either of these
  {
    const retired = plane.specifications && plane.specifications.retiredDate;
    if (plane.status === "Retired" && !retired) {
      err(rel, 'Status is "Retired" but specifications.retiredDate is empty. Add the date or year it left service.');
    }
    if ((plane.status === "In Service" || plane.status === "In Development") && retired) {
      err(rel, 'Status is "' + plane.status + '" but specifications.retiredDate is "' + retired + '". Set it to null, or change the status.');
    }
  }

  checkDates(rel, plane);

  if (countSources(plane) < 2) {
    warn(rel, "Relies on a single source. Please add at least one more, ideally not Wikipedia.");
  }

  // variants are { code, desc } and nothing else
  if (Array.isArray(plane.variants)) {
    plane.variants.forEach((v, i) => {
      if (!v || typeof v !== "object") { err(rel, "variants[" + i + "] should be an object with code and desc."); return; }
      const extra = Object.keys(v).filter((k) => k !== "code" && k !== "desc" && !k.startsWith("_"));
      if (extra.length) {
        err(rel, "variants[" + i + "] has fields that no longer exist (" + extra.join(", ") +
          "). A variant is { code, desc } only - anything longer belongs in the article.");
      }
    });
  }

  // survivors must be the object form, not a bare list
  if (plane.survivors && Array.isArray(plane.survivors)) {
    err(rel, '"survivors" is a list, which renders nothing. It must be an object: ' +
      '{ "intro": "...", "airframes": [ ... ] }.');
  }

  // Unfilled placeholders. A strict date-format check was tried here first
  // and was pure noise: this database deliberately writes prose into date
  // fields when the truth needs it - "Never entered service", or "2016 (US,
  // as QF-4 drones); 1992 (RAF)" - and nagging about that would teach
  // contributors to flatten real nuance into a tidy-looking wrong answer.
  // What IS worth catching is a field nobody got round to filling in.
  // "N/A" is deliberately NOT treated as one: a Wright Flyer has no ICAO
  // type code, and "not applicable" is the right answer there, not a gap.
  const PLACEHOLDERS = /^(\?+|tbd|tba|todo|xxx+|\.\.\.|fill in|your text here)$/i;
  // "??" is a documented convention in this database, not an oversight: an
  // entry whose specificationsNote explains what "??" stands for is saying
  // the figure is genuinely unpublished, which for a special access
  // programme like the B-21 is the honest answer and better than repeating
  // an unconfirmed estimate from the aviation press. Warning about it would
  // be nagging an entry for getting it right, so check for that note first.
  const note = String((plane.specifications && plane.specifications.specificationsNote) || "");
  const explainsPlaceholders = /\?\?/.test(note);

  const unfilled = [];
  (function scan(node, trail) {
    if (Array.isArray(node)) node.forEach((v, i) => scan(v, trail + "[" + i + "]"));
    else if (node && typeof node === "object") {
      for (const k of Object.keys(node)) scan(node[k], trail ? trail + "." + k : k);
    } else if (typeof node === "string" && PLACEHOLDERS.test(node.trim())) {
      if (explainsPlaceholders && trail.startsWith("specifications.")) return;
      unfilled.push(trail + ' = "' + node.trim() + '"');
    }
  })(plane, "");
  if (unfilled.length) {
    warn(rel, "Looks unfinished - these fields still hold a placeholder: " +
      unfilled.slice(0, 5).join(", ") +
      (unfilled.length > 5 ? " (and " + (unfilled.length - 5) + " more)" : "") +
      ". Better to leave a field out than to publish a placeholder.");
  }

  if (!Array.isArray(plane.quickFacts) || plane.quickFacts.length < 3) {
    warn(rel, "Fewer than three quickFacts. Four to six short, verifiable facts is the " +
      "house standard.");
  }

  // Optional hand-written FAQs: a list of { "q": "...", "a": "..." }, both plain text.
  if (plane.faq !== undefined) {
    if (!Array.isArray(plane.faq)) {
      err(rel, '"faq" must be a list of { "q": "question", "a": "answer" } items.');
    } else {
      plane.faq.forEach((item, i) => {
        const ok = item && typeof item.q === "string" && item.q.trim() &&
          typeof item.a === "string" && item.a.trim();
        if (!ok) {
          err(rel, "faq[" + i + '] needs both a "q" (question) and an "a" (answer), as text.');
        }
      });
    }
  }
}

function checkOperator(filename) {
  const rel = "operators/" + filename;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*\.json$/.test(filename)) {
    err(rel, "Not a valid filename - lowercase letters, digits and single hyphens only.");
    return;
  }
  let op;
  try {
    op = JSON.parse(fs.readFileSync(path.join(OPERATORS, filename), "utf8"));
  } catch (e) {
    err(rel, "Not valid JSON: " + e.message);
    return;
  }
  const stray = findUnderscoreKeys(op, "");
  if (stray.length) {
    err(rel, "Still contains template documentation lines that must be deleted: " +
      stray.slice(0, 6).join(", "));
  }
  if (!op.name) err(rel, 'Missing "name".');
  checkDates(rel, op);
}

/* ---- run ---- */
const validSlugs = validCategorySlugs();
if (!validSlugs) {
  warnings.push({ file: "categories.json", msg: "Not found or unreadable - category slugs were not checked." });
}

const aircraftFiles = fs.existsSync(AIRCRAFT) ? fs.readdirSync(AIRCRAFT).filter((f) => f.endsWith(".json")) : [];
const operatorFiles = fs.existsSync(OPERATORS) ? fs.readdirSync(OPERATORS).filter((f) => f.endsWith(".json")) : [];

aircraftFiles.forEach((f) => checkAircraft(f, validSlugs));
operatorFiles.forEach(checkOperator);

console.log("Checked " + aircraftFiles.length + " aircraft and " + operatorFiles.length + " operator entries.\n");

if (warnings.length) {
  console.log("Warnings (these do not fail the check):");
  warnings.forEach((w) => console.log("  " + w.file + "\n      " + w.msg));
  console.log("");
}

if (errors.length) {
  console.log("Problems that need fixing:\n");
  errors.forEach((e) => console.log("  " + e.file + "\n      " + e.msg + "\n"));
  console.log(errors.length + " problem(s) found.");
  process.exit(1);
}

console.log("All good - nothing here would break the site build.");
