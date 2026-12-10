/* WORKDAY-CORE-BEGIN —— 巡检日判定（纯函数，ES5）。服务器 require 这个文件；手机端 h5/index.html 里有一份逐字相同的拷贝
   （test/workday.test.js 会检查两边一致）。
   某科室某一天要不要日签，按顺序第一条命中的说了算：
     1. 这一天单独安排了「休息」/「上班」（info.marks）
     2. 科室巡检日规则（info.modes，按生效日期；没有 = 每天）：
        每天 daily   → 天天要求（节假日也要）
        工作日 workday → 跟全院工作日历（info.cal）：法定节假日休、调休上班日要；其余周一到周五要、周六周日休
   起算日（科室建立 / 巡检起算日）以前不要求，由调用方按原规则另外处理。
   info = { modes: [{from: 'YYYY-MM-DD', mode}], marks: {日期: {kind, note, by}}, cal: {日期: {kind, name}} } */
var WORKDAY = (function () {
  var MODES = { daily: '每天', workday: '工作日（周一到周五，跟工作日历：节假日休、调休上班）' };
  function weekday(date) {
    var p = String(date).split('-');
    return new Date(+p[0], +p[1] - 1, +p[2]).getDay();
  }
  function modeOn(info, date) {
    var l = (info && info.modes) || [], m = 'daily', i;
    for (i = 0; i < l.length; i++) if (l[i] && l[i].from <= date) m = l[i].mode;
    return m === 'workday' ? 'workday' : 'daily';
  }
  /* 这一天的情况：due = 要不要日签；why = 原因；label = 给人看的说明（休息日才有） */
  function dayInfo(info, date) {
    var mk = info && info.marks && info.marks[date];
    if (mk && (mk.kind === 'rest' || mk.kind === 'work')) {
      return { due: mk.kind === 'work', why: mk.kind === 'work' ? 'markWork' : 'markRest',
        label: mk.kind === 'work' ? '科室安排上班' : '科室安排休息', note: mk.note || '', by: mk.by || '' };
    }
    if (modeOn(info, date) !== 'workday') return { due: true, why: 'daily', label: '' };
    var c = info && info.cal && info.cal[date];
    if (c && c.kind === 'work') return { due: true, why: 'calWork', label: (c.name ? c.name + ' ' : '') + '调休上班' };
    if (c && c.kind === 'rest') return { due: false, why: 'calRest', label: c.name || '节假日' };
    var w = weekday(date);
    return (w === 0 || w === 6) ? { due: false, why: 'weekend', label: '周末' } : { due: true, why: 'workday', label: '' };
  }
  function isDue(info, date) { return dayInfo(info, date).due; }
  function dueFn(info) { return function (date) { return isDue(info, date); }; }
  return { MODES: MODES, weekday: weekday, modeOn: modeOn, dayInfo: dayInfo, isDue: isDue, dueFn: dueFn };
})();
/* WORKDAY-CORE-END */
if (typeof module !== 'undefined' && module.exports) module.exports = WORKDAY;
