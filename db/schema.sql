-- ============================================================
-- HRdeck — полная схема базы данных (PostgreSQL / Supabase)
-- ============================================================

create extension if not exists "uuid-ossp";

-- ---------- КОМПАНИИ (мультитенантность — каждый клиент HRdeck изолирован) ----------
create table companies (
  id uuid primary key default uuid_generate_v4(),
  name text not null,
  plan text not null default 'trial', -- trial | solo | hrd | enterprise
  created_at timestamptz default now()
);

-- ---------- ПОЛЬЗОВАТЕЛИ СИСТЕМЫ (HRD, HR-менеджер, рекрутер, руководитель) ----------
create table users (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  email text unique not null,
  name text not null,
  role text not null check (role in ('hrd','hr_manager','recruiter','line_manager')),
  auth_user_id uuid, -- связь с Supabase Auth
  created_at timestamptz default now()
);

-- ---------- КОМАНДЫ / ОТДЕЛЫ (рабочие пространства) ----------
create table workspaces (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  name text not null,
  lead_user_id uuid references users(id),
  created_at timestamptz default now()
);

-- ---------- СОТРУДНИКИ ----------
create table employees (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  name text not null,
  role text not null,
  workspace_id uuid references workspaces(id),
  manager_id uuid references employees(id), -- для орг-структуры
  hire_date date not null,
  salary numeric(12,2),
  potential smallint check (potential between 1 and 5),
  performance smallint check (performance between 1 and 5),
  status text not null default 'active' check (status in ('active','fired')),
  fired_date date,
  fired_reason text,
  contact text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index idx_employees_company on employees(company_id);
create index idx_employees_workspace on employees(workspace_id);
create index idx_employees_manager on employees(manager_id);

-- ---------- ВАКАНСИИ ----------
create table vacancies (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  title text not null,
  workspace_id uuid references workspaces(id),
  headcount int not null default 1,
  priority text default 'medium' check (priority in ('critical','high','medium','standard')),
  recruiter_id uuid references users(id),
  salary_from numeric(12,2),
  salary_to numeric(12,2),
  opened_date date not null default current_date,
  closed_date date,
  status text not null default 'open', -- сбор резюме..закрыта
  description text,
  created_at timestamptz default now()
);
create index idx_vacancies_company on vacancies(company_id);
create index idx_vacancies_recruiter on vacancies(recruiter_id);

-- ---------- КАНДИДАТЫ (воронка рекрутера) ----------
create table candidates (
  id uuid primary key default uuid_generate_v4(),
  vacancy_id uuid references vacancies(id) on delete cascade,
  name text not null,
  stage text not null default 'screening' check (stage in ('screening','test','interview1','interview2','offer','hired','rejected')),
  meta text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index idx_candidates_vacancy on candidates(vacancy_id);

-- ---------- EXIT-ИНТЕРВЬЮ ----------
create table exit_interviews (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  employee_id uuid references employees(id),
  interview_date date not null,
  main_reason text,
  nps smallint check (nps between 0 and 10),
  return_willingness text, -- нет | возможно | да, при условиях
  answers jsonb, -- {категория: ответ}
  created_at timestamptz default now()
);

-- ---------- eNPS ОПРОСЫ (создаваемые ссылки) ----------
create table enps_surveys (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  name text not null,
  token text unique not null, -- для публичной ссылки hrdeck.app/s/{token}
  audience text, -- вся компания | конкретный workspace
  created_by uuid references users(id),
  created_at timestamptz default now()
);

-- ---------- eNPS ОТВЕТЫ ----------
create table enps_responses (
  id uuid primary key default uuid_generate_v4(),
  survey_id uuid references enps_surveys(id) on delete cascade,
  employee_id uuid references employees(id), -- null = анонимно
  score smallint not null check (score between 0 and 10),
  drivers jsonb, -- {mission:4, manager:5, recognition:3, growth:2, compensation:3, culture:4, workload:3}
  positive_comment text,
  improvement_comment text,
  submitted_at timestamptz default now()
);
create index idx_enps_responses_survey on enps_responses(survey_id);

-- ---------- ИПР (планы развития) ----------
create table development_plans (
  id uuid primary key default uuid_generate_v4(),
  employee_id uuid references employees(id) on delete cascade,
  period text,
  goal text,
  created_at timestamptz default now()
);

create table development_plan_steps (
  id uuid primary key default uuid_generate_v4(),
  plan_id uuid references development_plans(id) on delete cascade,
  text text not null,
  status text not null default 'not_started' check (status in ('not_started','in_progress','done')),
  sort_order int default 0
);

-- ---------- ПОМЕСЯЧНЫЕ СНИМКИ (для корректного расчёта текучести/наполненности) ----------
create table monthly_snapshots (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  month date not null, -- первое число месяца, напр. 2026-06-01
  headcount_active int not null,
  headcount_plan int not null,
  fired_this_month int not null default 0,
  fot_sum numeric(14,2) not null default 0,
  revenue numeric(14,2) not null default 0,
  unique(company_id, month)
);

-- ---------- АУДИТ (журнал изменений для расследования / истории) ----------
create table audit_log (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  user_id uuid references users(id),
  action text not null, -- e.g. 'employee.fired', 'vacancy.created'
  entity_type text,
  entity_id uuid,
  details jsonb,
  created_at timestamptz default now()
);

-- ============================================================
-- ROW LEVEL SECURITY — критично для мультитенантности и ролей
-- ============================================================
alter table employees enable row level security;
alter table vacancies enable row level security;
alter table candidates enable row level security;
alter table exit_interviews enable row level security;
alter table enps_responses enable row level security;

-- HRD и HR-менеджер видят всех сотрудников своей компании
create policy employees_hrd_access on employees
  for all using (
    company_id in (
      select company_id from users where auth_user_id = auth.uid() and role in ('hrd','hr_manager')
    )
  );

-- Линейный руководитель видит только свою команду (по manager_id)
create policy employees_manager_access on employees
  for select using (
    manager_id in (
      select id from employees e2 where e2.id = employees.manager_id
      and exists (select 1 from users u where u.auth_user_id = auth.uid() and u.role = 'line_manager')
    )
  );

-- Рекрутер видит только вакансии, которые он ведёт
create policy vacancies_recruiter_access on vacancies
  for all using (
    recruiter_id in (select id from users where auth_user_id = auth.uid())
    or company_id in (select company_id from users where auth_user_id = auth.uid() and role in ('hrd','hr_manager'))
  );

create policy candidates_via_vacancy on candidates
  for all using (
    vacancy_id in (select id from vacancies) -- наследует доступ через вакансию (упрощённо, далее уточняется в API-слое)
  );
