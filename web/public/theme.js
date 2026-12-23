// Runs before the first paint, so that the page never flashes in the wrong colours.
try {
  const theme = localStorage.getItem('theme')
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme
} catch {
  // Storage can be blocked. The page then follows the system.
}
