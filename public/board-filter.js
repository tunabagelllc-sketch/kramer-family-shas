(function () {
  var box = document.getElementById('wlw-filters');
  if (!box) return;
  box.hidden = false; // filters only appear when this script runs; without it everything is listed
  var state = { person: '', gen: '', track: '', status: '' };
  var cards = Array.prototype.slice.call(document.querySelectorAll('.pcard'));
  var summary = document.getElementById('wlw-summary');
  var empty = document.getElementById('wlw-empty');
  var select = document.getElementById('f-person');

  function apply() {
    var people = 0, picks = 0;
    cards.forEach(function (c) {
      var okPerson = !state.person || c.getAttribute('data-person') === state.person;
      var okGen = !state.gen || c.getAttribute('data-gen') === state.gen;
      var shown = 0;
      Array.prototype.forEach.call(c.querySelectorAll('.pitem'), function (it) {
        var ok = okPerson && okGen &&
          (!state.track || it.getAttribute('data-track') === state.track) &&
          (!state.status || it.getAttribute('data-status') === state.status);
        it.hidden = !ok;
        if (ok) shown++;
      });
      c.hidden = shown === 0;
      if (shown) { people++; picks += shown; }
    });
    summary.textContent = 'Showing ' + people + (people === 1 ? ' person' : ' people') + ' · ' + picks + (picks === 1 ? ' pick' : ' picks');
    if (cards.length) empty.hidden = people > 0;
  }

  select.addEventListener('change', function () { state.person = select.value; apply(); });
  Array.prototype.forEach.call(box.querySelectorAll('.chips'), function (group) {
    var key = group.getAttribute('data-filter');
    group.addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b) return;
      Array.prototype.forEach.call(group.querySelectorAll('button'), function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); });
      state[key] = b.getAttribute('data-value');
      apply();
    });
  });
  document.getElementById('f-clear').addEventListener('click', function () {
    state = { person: '', gen: '', track: '', status: '' };
    select.value = '';
    Array.prototype.forEach.call(box.querySelectorAll('.chips'), function (group) {
      Array.prototype.forEach.call(group.querySelectorAll('button'), function (x, i) { x.setAttribute('aria-pressed', i === 0 ? 'true' : 'false'); });
    });
    apply();
  });
})();
