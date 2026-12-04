-- Supabase 清理脚本：删除 test-sync.js 写入的联通测试数据
-- 说明：anon 角色默认只有 select/insert/update 权限，无 delete 权限，
--       因此测试脚本通过 API 删除会返回 401 / 42501 permission denied。
--       请在 Supabase 控制台 SQL Editor 中执行本脚本（以项目所有者身份运行，不受 RLS 限制）。

-- 删除测试数据（id=999999，与业务数据 id=1 隔离，可安全删除）
DELETE FROM bonny_2026 WHERE id = 999999;

-- 如需让 anon 角色日后也能通过 API 清理测试数据，可取消下面这行的注释。
-- 注意：授予 delete 后，任何持有 publishable key 的客户端都能删除该表数据，请谨慎评估。
-- GRANT DELETE ON TABLE bonny_2026 TO anon;

-- 验证：执行后应返回 0 行
-- SELECT id, data FROM bonny_2026 WHERE id = 999999;
