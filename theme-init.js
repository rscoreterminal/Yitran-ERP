(() => {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  let theme = media.matches ? 'dark' : 'light';
  try {
    const savedTheme = window.localStorage.getItem('yitran-theme');
    if (savedTheme === 'light' || savedTheme === 'dark') theme = savedTheme;
  } catch (error) {
    console.warn('Theme preference is unavailable; using the system preference.', error);
  }
  document.documentElement.dataset.theme = theme;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.content = theme === 'dark' ? '#0a1422' : '#e8eff5';
})();
