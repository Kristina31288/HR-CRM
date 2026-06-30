-- ============================================================
-- HRdeck — миграция: добавляем текстовое поле "отдел" напрямую
-- в таблицы employees и vacancies, чтобы не зависеть от отдельной
-- таблицы workspaces при импорте и редактировании.
-- Выполнить этот файл в SQL Editor Supabase ОДИН РАЗ.
-- ============================================================

alter table employees add column if not exists department text;
alter table vacancies add column if not exists department text;
alter table employees add column if not exists manager text; -- имя руководителя как простой текст (без строгой связи через ID)

-- Индекс для быстрой фильтрации по отделу на дашборде
create index if not exists idx_employees_department on employees(department);
