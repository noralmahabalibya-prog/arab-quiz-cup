# كأس العرب للأسئلة

مسابقة أسبوعية 1 ضد 1 بين 22 دولة عربية.

```
npm install
npm start
```

- `PORT` منفذ الخادم (Render يحدده تلقائياً)
- `TOURNAMENT_START` تاريخ بداية البطولة بصيغة ISO (الافتراضي 2026-12-25T00:00:00+02:00)
- `DATA_DIR` مجلد حفظ النتائج (الافتراضي ./data)
- `/healthz` فحص الصحة

## التخزين
- إذا كان `DATABASE_URL` مضبوطاً تُحفظ النتائج والجولات المسجلة في PostgreSQL داخل مخطط معزول `arab_quiz_cup` (الجدول `arab_quiz_cup.state`)، ويُنشأ تلقائياً عند التشغيل.
- إذا لم يكن مضبوطاً أو فشل الاتصال، يُستخدم ملف JSON محلي.
- `GET /api/storage` يعرض نوع التخزين الحالي وعدد السجلات.

## Long-term round telemetry
- Production appends one compact row per finished player round to `arab_quiz_cup.round_telemetry_v1` (columns: `uid`, `t`, `data`). Rows are not pruned automatically. `state_v2.meta.telemetry` still contains only the latest 1,000 rounds.
- `data` array order: 0 hashed IP, 1 IP block digest (`sha256("aqc-block:" + IP)`, same as `BLOCKED_IP_SHA`), 2 shortened session ID, 3 country, 4 nickname, 5 points awarded, 6 result, 7 correct answers, 8 per-question milliseconds, 9 rejected fast answers, 10 flags (1 = flagged, 2 = voided), 11 ledger UID, 12 tournament day, 13 recovered from recent metadata (1 = yes).
- Entries copied from the older telemetry format have no IP block digest or ledger UID.
- `loadRetainedTelemetry(db, from, to)` decodes archived rounds. `planFutureRetainedDeduction(client, target)` is a read-only guarded planner; call it inside a transaction. Existing Oman and Syria deduction planners also fall back to this archive. Previously recorded migration decisions, including skipped ones, remain unchanged.
- `GET /api/admin/round-telemetry` provides paginated admin-only access. Local JSON mode appends to `DATA_DIR/round_telemetry_v1.jsonl`.
