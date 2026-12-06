-- Shared by SQLite (Node) and D1 (wrangler). Keep in step with migrations/postgres/0002_default_category.sql.
-- First run: seed one active category so users can file tickets before an admin configures any.
-- Only when the table is empty, so installs that already have categories are left untouched.
INSERT INTO categories (id, name_zh, name_en, description_zh, description_en, sort, active, created_at, updated_at)
SELECT '00000000-0000-7000-8000-000000000001', '一般问题', 'General', NULL, NULL, 0, 1,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE NOT EXISTS (SELECT 1 FROM categories);
