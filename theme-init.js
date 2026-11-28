(() => {
  let theme = 'light';
  try {
    const savedTheme = window.localStorage.getItem('yitran-theme');
    if (savedTheme === 'light' || savedTheme === 'dark') theme = savedTheme;
  } catch (error) {
    console.warn('Theme preference is unavailable; using the light theme.', error);
  }
  document.documentElement.dataset.theme = theme;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.content = theme === 'dark' ? '#0a1422' : '#eef4f9';
})();
