/**
 * export_keystroke_data.js
 *
 * Exports keystroke / behavioral research data from the Cybernetic Sabotage
 * MongoDB database for analysis.
 *
 * WHY THIS USES THE NATIVE MONGODB DRIVER INSTEAD OF THE MONGOOSE MODELS:
 * Mongoose, in strict schema mode, silently drops any field present in a
 * stored document but not declared in the current schema when you read
 * through a Mongoose Model. We already confirmed this exact behavior caused
 * `rawEvents` (and possibly `helpItemsUsed`, `attemptCount`, `rewardCategory`,
 * `pointsBefore`, `pointsAfter`) to be missing from saved documents. To make
 * sure this export script shows you the TRUE state of the data -- including
 * any fields that exist in the database but aren't in the current schema --
 * it talks to the database directly via the native driver, bypassing
 * Mongoose schema casting entirely.
 *
 * USAGE:
 *   1. npm install mongodb   (if not already a dependency in this project)
 *   2. Set MONGO_URI as an environment variable (same connection string
 *      your backend uses), e.g.:
 *        export MONGO_URI="mongodb+srv://...>"
 *   3. Edit export_config.json (exclude test accounts, set date range, etc.)
 *   4. node export_keystroke_data.js
 *
 * OUTPUT (written to the configured outputDir):
 *   - participants.csv              one row per participant (summary)
 *   - questions_flat.csv            one row per question attempt (flattened)
 *   - raw_events.jsonl              one line per question attempt, full rawEvents array
 *   - trigger_events.csv            SFI affective-state intervention log
 *   - user_responses.csv            free-text responses, if any
 *   - CONFIDENTIAL_username_mapping.json   (only if anonymize=true -- keep private)
 *   - data_quality_report.md        human-readable summary of everything
 *                                    the script found, flagged, or excluded
 */

const { MongoClient, ObjectId } = require('mongodb');
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'export_config.json');

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(`Config file not found at ${CONFIG_PATH}. Copy export_config.json and edit it first.`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
}

// ---------- small CSV helper (no external dependency) ----------

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  let str;
  if (typeof value === 'object') {
    str = JSON.stringify(value);
  } else {
    str = String(value);
  }
  if (/[",\n\r]/.test(str)) {
    str = '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function writeCsv(filePath, rows) {
  if (rows.length === 0) {
    fs.writeFileSync(filePath, '');
    return;
  }
  // Union of all keys across all rows, so no column is silently missing
  // just because the first row didn't happen to have it.
  const keySet = new Set();
  rows.forEach((row) => Object.keys(row).forEach((k) => keySet.add(k)));
  const keys = Array.from(keySet);

  const lines = [keys.join(',')];
  rows.forEach((row) => {
    lines.push(keys.map((k) => csvEscape(row[k])).join(','));
  });
  fs.writeFileSync(filePath, lines.join('\n'));
}

// ---------- anonymization ----------

function buildAnonymizationMap(usernames, anonymize) {
  const map = {};
  if (!anonymize) {
    usernames.forEach((u) => (map[u] = u));
    return map;
  }
  const sorted = [...usernames].sort(); // stable order
  sorted.forEach((u, i) => {
    map[u] = 'P' + String(i + 1).padStart(3, '0');
  });
  return map;
}

// ---------- main ----------

async function main() {
  const config = loadConfig();
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error('MONGO_URI environment variable is not set. Set it to the same connection string your backend uses.');
    process.exit(1);
  }

  fs.mkdirSync(config.outputDir, { recursive: true });

  const client = new MongoClient(uri);
  const report = {
    excludedTestAccounts: [],
    totalUsersInDb: 0,
    usersAfterFiltering: 0,
    usersExcludedByDateRange: 0,
    usersExcludedAsIncomplete: [],
    incompleteButIncludedCount: 0,
    incompleteParticipants: [],
    questionsMissingFeatures: 0,
    questionsMissingRawEvents: 0,
    duplicateQuestionAttempts: [],
    fieldsSeenAcrossQuestions: new Set(),
    schemaDeclaredQuestionFields: [
      'questionId', 'timeUsed', 'hintsUsed', 'query', 'isCorrect', 'features', 'rawEvents',
    ],
    negativeOrInvalidTimeUsed: 0,
    totalQuestionRows: 0,
    totalRawEventCount: 0,
    triggerEventCount: 0,
    zeroBasedQuestionIdRowsNormalized: [],
    nonNumericQuestionIds: [],
  };

  try {
    await client.connect();
    const db = client.db(); // uses the database name embedded in MONGO_URI

    const excludeSet = new Set((config.excludeUsernames || []).map((u) => u.toLowerCase()));
    const dateStart = config.dateRange?.start ? new Date(config.dateRange.start) : null;
    const dateEnd = config.dateRange?.end ? new Date(config.dateRange.end) : null;

    // ---- USERS ----
    const allUsers = await db.collection('users').find({}).toArray();
    report.totalUsersInDb = allUsers.length;

    const filteredUsers = allUsers.filter((u) => {
      if (excludeSet.has((u.username || '').toLowerCase())) {
        report.excludedTestAccounts.push(u.username);
        return false;
      }
      if (dateStart || dateEnd) {
        const created = u.createdAt ? new Date(u.createdAt) : null;
        if (!created) return false; // can't date-filter a doc with no timestamp
        if (dateStart && created < dateStart) {
          report.usersExcludedByDateRange++;
          return false;
        }
        if (dateEnd && created > dateEnd) {
          report.usersExcludedByDateRange++;
          return false;
        }
      }
      return true;
    });
    // ---- completion filter (derived from the data itself, not from the
    // totalQueriesSolved field, which is known to be unreliable in sessions
    // played on older, buggy versions of the game) ----
    const requiredIds = new Set((config.totalQuestionIds || []).map(String));

    // Some older accounts stored questionId as the 0-based array index
    // (GameState.currentQueryIndex, values 0-11) instead of the 1-based
    // question number (values 1-12) that newer/sample data uses. This was
    // confirmed by an earlier export script (export_data.py) in this same
    // scripts folder, which normalizes a questionId of 0 up to 1. We do the
    // same here for consistency with that prior work, and flag every row
    // this touches in the data quality report -- note that this can only
    // reliably detect and fix the '0' case; a 0-based '1' through '11' is
    // indistinguishable from an already-correct 1-based '1' through '11',
    // so this normalization is a known partial fix, not a guarantee every
    // row is correctly numbered.
    // Pure version (no logging) used wherever we just need the normalized
    // value, including in the pre-filtering completion check below, which
    // runs over ALL users (not just the ones ultimately included) and would
    // otherwise double-count report entries alongside the main per-row loop.
    function normalizeQuestionId(rawId) {
      const n = Number(rawId);
      if (Number.isNaN(n)) return String(rawId);
      if (n === 0) return '1';
      return String(n);
    }

    function getSolvedQuestionIds(user) {
      const solved = new Set();
      (user.questions || []).forEach((q) => {
        if (q.isCorrect === true) solved.add(normalizeQuestionId(q.questionId));
      });
      return solved;
    }

    // Completion status computed for EVERY account that passed the account
    // and date filters, regardless of requireFullCompletion -- so it can be
    // attached to every participant row as fully_completed /
    // missing_question_ids even when nobody is actually excluded for it.
    const completionStatusByUsername = {};
    filteredUsers.forEach((u) => {
      const solved = getSolvedQuestionIds(u);
      const missing = Array.from(requiredIds).filter((id) => !solved.has(id));
      completionStatusByUsername[u.username] = {
        fullyCompleted: missing.length === 0,
        missingQuestionIds: missing,
      };
    });

    const completionFilteredUsers = filteredUsers.filter((u) => {
      if (!config.requireFullCompletion) return true;
      const { fullyCompleted, missingQuestionIds } = completionStatusByUsername[u.username];
      if (!fullyCompleted) {
        report.usersExcludedAsIncomplete.push({ username: u.username, missingQuestionIds });
        return false;
      }
      return true;
    });

    report.usersAfterFiltering = completionFilteredUsers.length;
    report.incompleteButIncludedCount = completionFilteredUsers.filter(
      (u) => !completionStatusByUsername[u.username].fullyCompleted
    ).length;

    const usernameMap = buildAnonymizationMap(
      completionFilteredUsers.map((u) => u.username),
      config.anonymize
    );

    if (config.anonymize) {
      fs.writeFileSync(
        path.join(config.outputDir, 'CONFIDENTIAL_username_mapping.json'),
        JSON.stringify(usernameMap, null, 2)
      );
    }

    // ---- participants.csv + questions_flat.csv + raw_events.jsonl ----
    const participantRows = [];
    const questionRows = [];
    const rawEventsStream = fs.createWriteStream(path.join(config.outputDir, 'raw_events.jsonl'));
    // Used afterward to match trigger_events to a record_id by participant +
    // question + closest timestamp. Keyed by participant_id, each value is
    // an array of { recordId, questionId, approxSubmitMs }.
    const recordsByParticipant = {};

    for (const user of completionFilteredUsers) {
      const pid = usernameMap[user.username];
      const questions = Array.isArray(user.questions) ? user.questions : [];

      if (questions.length < (config.minQuestionsForComplete ?? 12)) {
        report.incompleteParticipants.push({ participant_id: pid, questionsCompleted: questions.length });
      }

      const seenQuestionIds = new Set();
      let questionRowsWithRawEvents = 0;
      let questionRowsWithFeatures = 0;

      questions.forEach((q, idx) => {
        report.totalQuestionRows++;

        // Track every field actually present on this subdocument, so we can
        // report any field the schema doesn't declare (e.g. helpItemsUsed,
        // attemptCount, rewardCategory, pointsBefore, pointsAfter if they
        // were never added to questionSchema).
        Object.keys(q).forEach((k) => report.fieldsSeenAcrossQuestions.add(k));

        const featuresObj = q.features && typeof q.features === 'object' ? q.features : {};
        const featuresEmpty = Object.keys(featuresObj).length === 0;
        if (featuresEmpty) report.questionsMissingFeatures++;
        else questionRowsWithFeatures++;

        const rawEventsArr = Array.isArray(q.rawEvents) ? q.rawEvents : [];
        if (rawEventsArr.length === 0) report.questionsMissingRawEvents++;
        else questionRowsWithRawEvents++;
        report.totalRawEventCount += rawEventsArr.length;

        if (typeof q.timeUsed !== 'number' || isNaN(q.timeUsed) || q.timeUsed < 0) {
          report.negativeOrInvalidTimeUsed++;
        }

        // Normalize questionId and log it here (once per actual exported
        // row), not in the earlier completion pre-check, so report counts
        // aren't doubled.
        const rawQuestionId = q.questionId;
        const normN = Number(rawQuestionId);
        let questionId;
        if (Number.isNaN(normN)) {
          report.nonNumericQuestionIds.push({ participant_id: pid, questionId: rawQuestionId });
          questionId = String(rawQuestionId);
        } else if (normN === 0) {
          report.zeroBasedQuestionIdRowsNormalized.push({ participant_id: pid, originalQuestionId: rawQuestionId });
          questionId = '1';
        } else {
          questionId = String(normN);
        }

        if (seenQuestionIds.has(questionId)) {
          report.duplicateQuestionAttempts.push({ participant_id: pid, questionId });
        }
        seenQuestionIds.add(questionId);

        // A single id that uniquely identifies this participant + question +
        // attempt, so questions_flat.csv, raw_events.jsonl, and
        // trigger_events.csv can all be joined on the same key.
        const recordId = `${pid}_${questionId}_${idx}`;

        // Approximate wall-clock time this attempt was submitted, used below
        // to match trigger_events (which have their own timestamp_ms) to a
        // record_id. Preferred source: the last 'query_submit' raw event for
        // this attempt, which carries the actual submit timestamp. Fallback:
        // the MongoDB ObjectId's embedded creation time (second precision),
        // used only when rawEvents is empty for this row.
        let approxSubmitMs = null;
        let timestampSource = 'none';
        const submitEvents = rawEventsArr.filter((e) => e.event_type === 'query_submit');
        if (submitEvents.length > 0) {
          const last = submitEvents[submitEvents.length - 1];
          approxSubmitMs = new Date(last.timestamp).getTime();
          timestampSource = 'rawEvents.query_submit';
        } else if (q._id) {
          try {
            approxSubmitMs = new ObjectId(q._id).getTimestamp().getTime();
            timestampSource = 'objectId_second_precision';
          } catch (e) {
            // leave null if _id isn't a valid ObjectId for some reason
          }
        }

        // Flatten features into their own columns (features structure is
        // assumed consistent across rows -- verify this in the report).
        const flatRow = {
          record_id: recordId,
          participant_id: pid,
          attempt_order_index: idx,
          questionId: questionId,
          questionId_raw: rawQuestionId,
          isCorrect: q.isCorrect,
          timeUsed: q.timeUsed,
          hintsUsed: q.hintsUsed,
          query: q.query,
          rawEventsCount: rawEventsArr.length,
          has_raw_events: rawEventsArr.length > 0,
          has_features: !featuresEmpty,
          approx_submit_timestamp_ms: approxSubmitMs,
          timestamp_source: timestampSource,
          // Any field present on the subdocument that ISN'T one of the ones
          // we explicitly pulled above gets included too, so nothing the
          // database actually contains is silently dropped by this script.
        };
        Object.keys(q).forEach((k) => {
          if (!(k in flatRow) && k !== 'features' && k !== 'rawEvents') {
            flatRow[k] = typeof q[k] === 'object' ? JSON.stringify(q[k]) : q[k];
          }
        });
        Object.entries(featuresObj).forEach(([fk, fv]) => {
          flatRow['feature_' + fk] = fv;
        });

        questionRows.push(flatRow);

        if (!recordsByParticipant[pid]) recordsByParticipant[pid] = [];
        recordsByParticipant[pid].push({
          recordId,
          questionId,
          approxSubmitMs,
        });

        if (rawEventsArr.length > 0) {
          rawEventsStream.write(
            JSON.stringify({
              record_id: recordId,
              participant_id: pid,
              attempt_order_index: idx,
              questionId,
              events: rawEventsArr,
            }) + '\n'
          );
        }
      });

      const completionStatus = completionStatusByUsername[user.username] || { fullyCompleted: false, missingQuestionIds: [] };
      participantRows.push({
        participant_id: pid,
        totalQuestionsRecorded: questions.length,
        totalQueriesSolved: user.totalQueriesSolved,
        finalScore: user.score,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        fully_completed: completionStatus.fullyCompleted,
        missing_question_ids: completionStatus.missingQuestionIds.join(';'),
        // Use these to split the sample into "has keystroke-level data" vs
        // "pre-dates rawEvents instrumentation" groups without re-deriving
        // it from questions_flat.csv yourself.
        question_rows_with_raw_events: questionRowsWithRawEvents,
        question_rows_with_features: questionRowsWithFeatures,
        has_any_raw_events: questionRowsWithRawEvents > 0,
      });
    }

    rawEventsStream.end();
    writeCsv(path.join(config.outputDir, 'participants.csv'), participantRows);
    writeCsv(path.join(config.outputDir, 'questions_flat.csv'), questionRows);

    // Only usernames that survived BOTH the account-level filters (test
    // accounts, date range) AND the full-completion filter get their
    // trigger_events / user_responses rows included -- this keeps all four
    // output files describing the exact same set of participants.
    const includedUsernamesLower = new Set(completionFilteredUsers.map((u) => u.username.toLowerCase()));

    // ---- TRIGGER EVENTS (SFI affective-state log) ----
    const allTriggerEvents = await db.collection('triggerevents').find({}).toArray();
    const filteredTriggerEvents = allTriggerEvents.filter((e) =>
      includedUsernamesLower.has((e.username || '').toLowerCase())
    );
    report.triggerEventCount = filteredTriggerEvents.length;

    // Match each trigger event to the question attempt (record_id) it most
    // likely occurred during: same participant, same question (query_index
    // is 0-based, questionId strings in `users.questions` are 1-based, e.g.
    // query_index 0 == questionId '1'), and the closest approx_submit
    // timestamp that is AT OR AFTER the trigger's timestamp_ms (a trigger
    // fires while the student is still working on that attempt, before they
    // submit it). If no submit timestamp is at/after the trigger, falls back
    // to the closest one in either direction and flags it as a looser match.
    let unmatchedTriggerCount = 0;
    const triggerRows = filteredTriggerEvents.map((e) => {
      const pid = usernameMap[e.username] ?? e.username;
      const candidates = (recordsByParticipant[pid] || []).filter(
        (r) => r.questionId === String(Number(e.query_index) + 1) && r.approxSubmitMs !== null
      );

      let matchedRecordId = null;
      let matchQuality = 'no_candidates';
      if (candidates.length > 0) {
        const after = candidates.filter((r) => r.approxSubmitMs >= e.timestamp_ms);
        if (after.length > 0) {
          after.sort((a, b) => a.approxSubmitMs - b.approxSubmitMs);
          matchedRecordId = after[0].recordId;
          matchQuality = 'submit_after_trigger';
        } else {
          candidates.sort(
            (a, b) => Math.abs(a.approxSubmitMs - e.timestamp_ms) - Math.abs(b.approxSubmitMs - e.timestamp_ms)
          );
          matchedRecordId = candidates[0].recordId;
          matchQuality = 'closest_fallback_no_later_submit';
        }
      }
      if (!matchedRecordId) unmatchedTriggerCount++;

      return {
        participant_id: pid,
        matched_record_id: matchedRecordId,
        match_quality: matchQuality,
        timestamp_ms: e.timestamp_ms,
        query_index: e.query_index,
        detected_state: e.detected_state,
        probabilities: JSON.stringify(e.probabilities),
        // marker_evidence is exported as-is, but see the data quality report
        // and your sfi backend code: in sampled records this field has been
        // identical to `probabilities`, which would mean it currently carries
        // no information beyond what `probabilities` already has. Verify
        // backend/sfi/ before treating this as independent evidence data.
        marker_evidence: JSON.stringify(e.marker_evidence),
        triny_message: e.triny_message,
      };
    });
    writeCsv(path.join(config.outputDir, 'trigger_events.csv'), triggerRows);

    // ---- USER RESPONSES (free text, if used) ----
    const allResponses = await db.collection('userresponses').find({}).toArray();
    const filteredResponses = allResponses.filter((r) =>
      includedUsernamesLower.has((r.username || '').toLowerCase())
    );
    // 'Not Selected' is this survey's sentinel for an unanswered question --
    // converted to a true empty value here so statistics tools treat it as
    // missing data (NA) instead of as a real response category.
    function cleanSurveyValue(v) {
      if (v === 'Not Selected') return '';
      return v;
    }
    const responseRows = filteredResponses.map((r) => {
      const row = { participant_id: usernameMap[r.username] ?? r.username };
      const responsesObj = r.responses && typeof r.responses === 'object' ? r.responses : {};
      Object.entries(responsesObj).forEach(([k, v]) => {
        row['survey_' + k] = cleanSurveyValue(v);
      });
      return row;
    });
    writeCsv(path.join(config.outputDir, 'user_responses.csv'), responseRows);

    // Per-question 'Not Selected' rate, for reporting survey completeness.
    const surveyMissingCounts = {};
    const surveyTotalCounts = {};
    filteredResponses.forEach((r) => {
      const responsesObj = r.responses && typeof r.responses === 'object' ? r.responses : {};
      Object.entries(responsesObj).forEach(([k, v]) => {
        surveyTotalCounts[k] = (surveyTotalCounts[k] || 0) + 1;
        if (v === 'Not Selected') surveyMissingCounts[k] = (surveyMissingCounts[k] || 0) + 1;
      });
    });

    // ---- DATA QUALITY REPORT ----
    const undeclaredFields = Array.from(report.fieldsSeenAcrossQuestions).filter(
      (f) => !report.schemaDeclaredQuestionFields.includes(f)
    );

    const reportLines = [];
    reportLines.push('# Data Export Quality Report');
    reportLines.push('');
    reportLines.push(`Generated: ${new Date().toISOString()}`);
    reportLines.push('');
    reportLines.push('## Filtering summary');
    reportLines.push(`- Total user documents in database: ${report.totalUsersInDb}`);
    reportLines.push(`- Excluded as test/dev accounts: ${report.excludedTestAccounts.length} (${report.excludedTestAccounts.join(', ') || 'none'})`);
    reportLines.push(`- Excluded by date range filter (createdAt < ${config.dateRange?.start ?? 'n/a'}): ${report.usersExcludedByDateRange}`);
    if (config.requireFullCompletion) {
      reportLines.push(`- Excluded as incomplete (did not have a correct attempt for every id in totalQuestionIds): ${report.usersExcludedAsIncomplete.length}`);
      if (report.usersExcludedAsIncomplete.length > 0) {
        report.usersExcludedAsIncomplete.forEach((u) =>
          reportLines.push(`  - ${u.username}: never solved question(s) ${u.missingQuestionIds.join(', ')}`)
        );
      }
    } else {
      reportLines.push('- Completion filter is OFF (requireFullCompletion: false): nobody was excluded for being');
      reportLines.push('  incomplete. Every participant row in participants.csv has a `fully_completed` column');
      reportLines.push(`  and a \`missing_question_ids\` column instead, so you can filter in your own analysis.`);
      reportLines.push(`  Of the participants included below, ${report.incompleteButIncludedCount} are NOT fully completed.`);
    }
    reportLines.push(`- Participants included in export: ${report.usersAfterFiltering}`);
    reportLines.push('');
    reportLines.push('## Completeness (informational only -- not a filter)');
    reportLines.push(`- Among INCLUDED participants, those with fewer than ${config.minQuestionsForComplete ?? 12} total recorded question rows (retries count separately, so this is normally >= 12 even for a clean completion):`);
    if (report.incompleteParticipants.length === 0) {
      reportLines.push('  - None.');
    } else {
      report.incompleteParticipants.forEach((p) =>
        reportLines.push(`  - ${p.participant_id}: ${p.questionsCompleted} question rows recorded`)
      );
    }
    reportLines.push('');
    reportLines.push('## Field integrity');
    reportLines.push(`- Total question-attempt rows exported: ${report.totalQuestionRows}`);
    reportLines.push(`- Rows with an empty/missing \`features\` object: ${report.questionsMissingFeatures}`);
    reportLines.push(`- Rows with an empty/missing \`rawEvents\` array: ${report.questionsMissingRawEvents}`);
    reportLines.push(`- Rows with invalid/negative \`timeUsed\`: ${report.negativeOrInvalidTimeUsed}`);
    reportLines.push(`- Total raw keystroke events across all rows: ${report.totalRawEventCount}`);
    reportLines.push('');
    reportLines.push('### Splitting the sample: pre- vs post- rawEvents instrumentation');
    reportLines.push('rawEvents was only added to the schema recently, so most historical data predates it.');
    reportLines.push('Use these columns to split your sample rather than treating the whole export as uniform:');
    reportLines.push('  - participants.csv: `has_any_raw_events` (true/false per participant), plus');
    reportLines.push('    `question_rows_with_raw_events` and `question_rows_with_features` (counts).');
    reportLines.push('  - questions_flat.csv: `has_raw_events` and `has_features` (true/false per row).');
    const participantsWithAnyRaw = participantRows.filter((p) => p.has_any_raw_events).length;
    reportLines.push(`- Participants with at least one rawEvents-instrumented row: ${participantsWithAnyRaw} / ${participantRows.length}`);
    reportLines.push(`- Participants with none (pre-dates instrumentation): ${participantRows.length - participantsWithAnyRaw} / ${participantRows.length}`);
    reportLines.push('');
    if (undeclaredFields.length > 0) {
      reportLines.push('### WARNING: fields found in the database that are NOT declared in questionSchema');
      reportLines.push('These were exported anyway (the script bypasses Mongoose schema stripping), but if your');
      reportLines.push('schema does not declare them, any documents saved before you add them to the schema may');
      reportLines.push('be missing them entirely even though this report lists the field name as "seen":');
      undeclaredFields.forEach((f) => reportLines.push(`  - ${f}`));
      reportLines.push('');
    }
    reportLines.push('## questionId numbering consistency');
    reportLines.push('An earlier export script (export_data.py, found in backend/scripts/) revealed that some');
    reportLines.push('older accounts store questionId as a 0-based index (0-11) instead of the 1-based question');
    reportLines.push('number (1-12) seen in newer data. This export normalizes a questionId of 0 up to \'1\' for');
    reportLines.push('consistency, matching export_data.py\'s approach. The original raw value is preserved in');
    reportLines.push('questions_flat.csv as `questionId_raw` so you can inspect it yourself.');
    reportLines.push(`- Rows where questionId was 0 and got normalized to 1: ${report.zeroBasedQuestionIdRowsNormalized.length}`);
    if (report.zeroBasedQuestionIdRowsNormalized.length > 0) {
      reportLines.push('  IMPORTANT CAVEAT: this can only detect and fix the \'0\' case. If an account\'s 0-based');
      reportLines.push('  scheme produced questionId values 1 through 11 (meaning questions 2 through 12), those');
      reportLines.push('  are indistinguishable from an already-correct 1-based 1 through 11 and are NOT corrected');
      reportLines.push('  here -- this means some rows below may be silently mis-numbered by one question. If any');
      reportLines.push('  of the participants below are central to your analysis, manually inspect their full');
      reportLines.push('  `questions` array order in MongoDB against their query text to confirm numbering:');
      report.zeroBasedQuestionIdRowsNormalized.forEach((r) =>
        reportLines.push(`  - ${r.participant_id}: original questionId was ${JSON.stringify(r.originalQuestionId)}`)
      );
    }
    if (report.nonNumericQuestionIds.length > 0) {
      reportLines.push(`- Rows with a non-numeric questionId (left as-is, not normalized): ${report.nonNumericQuestionIds.length}`);
      report.nonNumericQuestionIds.forEach((r) =>
        reportLines.push(`  - ${r.participant_id}: questionId = ${JSON.stringify(r.questionId)}`)
      );
    }
    reportLines.push('');
    reportLines.push('## Duplicate attempts');
    if (report.duplicateQuestionAttempts.length === 0) {
      reportLines.push('- No participant has more than one recorded attempt for the same questionId.');
    } else {
      reportLines.push('- The following participants have multiple recorded attempts for the same questionId.');
      reportLines.push('  This may be expected (retries) or may indicate a logging bug -- decide your deduplication');
      reportLines.push('  policy before running statistics that assume one row per question per participant:');
      report.duplicateQuestionAttempts.forEach((d) =>
        reportLines.push(`  - ${d.participant_id}, questionId ${d.questionId}`)
      );
    }
    reportLines.push('');
    reportLines.push('## record_id and cross-file joining');
    reportLines.push('Every row in questions_flat.csv and raw_events.jsonl has a `record_id` in the form');
    reportLines.push('`{participant_id}_{questionId}_{attempt_order_index}` -- use it to join the two files on');
    reportLines.push('the exact same attempt. trigger_events.csv has a `matched_record_id` column instead,');
    reportLines.push('pointing at the attempt each trigger most likely occurred during, with a `match_quality`');
    reportLines.push('column explaining how confident that match is:');
    reportLines.push('  - submit_after_trigger: the matched attempt was submitted at or after the trigger fired,');
    reportLines.push('    within the same question -- the normal, high-confidence case.');
    reportLines.push('  - closest_fallback_no_later_submit: no attempt for that question was submitted after the');
    reportLines.push('    trigger\'s timestamp, so the closest one in either direction was used instead. Treat these');
    reportLines.push('    as lower-confidence matches.');
    reportLines.push('  - no_candidates: could not be matched to any attempt at all (e.g. that question/participant');
    reportLines.push('    has no rawEvents and no question document to derive even a second-precision timestamp');
    reportLines.push('    from). matched_record_id is empty for these.');
    reportLines.push(`- Triggers with no match at all: ${unmatchedTriggerCount} out of ${triggerRows.length}`);
    reportLines.push('');
    reportLines.push('Timestamp precision used per question row is recorded in `timestamp_source`:');
    reportLines.push('  - rawEvents.query_submit: millisecond-precision, taken from the actual submit event.');
    reportLines.push('  - objectId_second_precision: no rawEvents were recorded for this attempt (e.g. it predates');
    reportLines.push('    the rawEvents instrumentation), so the timestamp is reconstructed from the MongoDB');
    reportLines.push('    ObjectId\'s embedded creation time, accurate only to the second, and reflects when the');
    reportLines.push('    subdocument was created, not necessarily the exact submit moment.');
    reportLines.push('  - none: no timestamp could be derived at all; this row cannot be matched to trigger_events.');
    reportLines.push('');
    reportLines.push('## Survey completeness (user_responses.csv)');
    reportLines.push('"Not Selected" entries were converted to empty values in the exported CSV so statistics');
    reportLines.push('tools treat them as missing (NA) rather than as a real answer choice. Missing rate per question:');
    if (Object.keys(surveyTotalCounts).length === 0) {
      reportLines.push('  - No survey responses in this export.');
    } else {
      Object.keys(surveyTotalCounts).sort().forEach((k) => {
        const missing = surveyMissingCounts[k] || 0;
        const total = surveyTotalCounts[k];
        const pct = ((missing / total) * 100).toFixed(1);
        reportLines.push(`  - ${k}: ${missing}/${total} not selected (${pct}%)`);
      });
    }
    reportLines.push('');
    reportLines.push('## Other collections');
    reportLines.push(`- trigger_events.csv: ${report.triggerEventCount} rows (after exclusions)`);
    reportLines.push(`- user_responses.csv: ${responseRows.length} rows (after exclusions)`);
    reportLines.push('');
    reportLines.push('## marker_evidence -- unresolved question, do not treat as independent data yet');
    reportLines.push('In sampled trigger_events documents, `marker_evidence` was byte-for-byte identical to');
    reportLines.push('`probabilities`. If this holds across the whole collection, `marker_evidence` currently');
    reportLines.push('carries no information beyond the state probabilities and should not be used as if it were');
    reportLines.push('independent behavioral evidence until backend/sfi/ is checked for a variable-assignment bug.');
    reportLines.push('');
    reportLines.push('## Files written');
    reportLines.push('- participants.csv');
    reportLines.push('- questions_flat.csv (includes record_id, questionId_raw, approx_submit_timestamp_ms, timestamp_source)');
    reportLines.push('- raw_events.jsonl (includes record_id)');
    reportLines.push('- trigger_events.csv (includes matched_record_id, match_quality)');
    reportLines.push('- user_responses.csv (Not Selected -> empty/NA)');
    if (config.anonymize) {
      reportLines.push('- CONFIDENTIAL_username_mapping.json  <-- DO NOT share or upload with the paper');
    }

    fs.writeFileSync(path.join(config.outputDir, 'data_quality_report.md'), reportLines.join('\n'));

    console.log('Export complete. See data_quality_report.md in your output directory before analyzing anything.');
    console.log(`Output directory: ${path.resolve(config.outputDir)}`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('Export failed:', err);
  process.exit(1);
});
