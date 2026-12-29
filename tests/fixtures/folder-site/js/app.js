(function () {
  var out = document.getElementById('js-text');
  if (out) out.textContent = '脚本已运行';
  var btn = document.getElementById('toggle');
  var clickOut = document.getElementById('click-out');
  if (btn && clickOut) {
    var n = 0;
    btn.addEventListener('click', function () {
      n += 1;
      clickOut.textContent = '已点击 ' + n + ' 次';
    });
  }
})();
