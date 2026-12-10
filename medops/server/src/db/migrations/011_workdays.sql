-- 巡检日与休息日：周末 / 法定节假日不上班的科室，休息日不要求日签（可以照常录、签，不强制）。
-- 只加表：回退到旧版本时旧代码看不到这几张表，照常运行（只是又变回每天都要求日签）。

-- 科室的巡检日规则（按生效日期）：daily = 每天（默认，没有记录的科室都是每天）；
-- workday = 工作日（周一到周五，并跟全院工作日历：法定节假日休、调休上班日要巡检）
CREATE TABLE IF NOT EXISTS dept_schedules (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  dept_id    INTEGER NOT NULL REFERENCES depts(id),
  from_date  TEXT NOT NULL,
  mode       TEXT NOT NULL CHECK(mode IN ('daily','workday')),
  created_at TEXT NOT NULL,
  created_by INTEGER,
  UNIQUE(dept_id, from_date)
);

-- 某科室某一天单独安排：rest = 这天休息（不要求日签）；work = 这天上班（要求日签）。优先于巡检日规则
CREATE TABLE IF NOT EXISTS dept_day_marks (
  dept_id    INTEGER NOT NULL REFERENCES depts(id),
  date       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK(kind IN ('rest','work')),
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  created_by INTEGER,
  by_name    TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (dept_id, date)
);

-- 全院工作日历：rest = 法定节假日放假；work = 调休上班（周末也要上班）。只对「工作日」科室起作用
CREATE TABLE IF NOT EXISTS work_calendar (
  date       TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK(kind IN ('rest','work')),
  name       TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  updated_by INTEGER
);
