-- Supabase 初始化脚本：邦尼销售工作台年度数据表
-- 适配层按年度访问 bonny_<year>，表结构：id int primary key, data jsonb
-- 幂等设计：可重复执行，不会删除已有数据

GRANT USAGE ON SCHEMA public TO anon;

-- ============ 2026 ============
CREATE TABLE IF NOT EXISTS bonny_2026 (
  id   int PRIMARY KEY,
  data jsonb
);
ALTER TABLE bonny_2026 ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON TABLE bonny_2026 TO anon;
DROP POLICY IF EXISTS "bonny_2026_anon_all" ON bonny_2026;
CREATE POLICY "bonny_2026_anon_all"
  ON bonny_2026
  FOR ALL
  TO anon
  USING (true)
  WITH CHECK (true);

-- ============ 2027 ============
CREATE TABLE IF NOT EXISTS bonny_2027 (
  id   int PRIMARY KEY,
  data jsonb
);
ALTER TABLE bonny_2027 ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON TABLE bonny_2027 TO anon;
DROP POLICY IF EXISTS "bonny_2027_anon_all" ON bonny_2027;
CREATE POLICY "bonny_2027_anon_all"
  ON bonny_2027
  FOR ALL
  TO anon
  USING (true)
  WITH CHECK (true);

-- ============ 2028 ============
CREATE TABLE IF NOT EXISTS bonny_2028 (
  id   int PRIMARY KEY,
  data jsonb
);
ALTER TABLE bonny_2028 ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON TABLE bonny_2028 TO anon;
DROP POLICY IF EXISTS "bonny_2028_anon_all" ON bonny_2028;
CREATE POLICY "bonny_2028_anon_all"
  ON bonny_2028
  FOR ALL
  TO anon
  USING (true)
  WITH CHECK (true);

-- 执行后可在 Supabase 控制台 Table Editor 中确认三张表的 RLS 已启用且策略生效。
