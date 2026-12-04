(function () {
  try {
    var v = window.localStorage.getItem('app-appearance');
    var mode = v === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-appearance', mode);
  } catch {
    document.documentElement.setAttribute('data-appearance', 'light');
  }
})();
