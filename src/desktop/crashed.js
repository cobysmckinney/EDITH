// The crash page's one script: shows the newest debug pack that main put in
// the page's address. As text, never markup.
const pack = new URLSearchParams(location.search).get('pack');
if (pack) {
  document.getElementById('pack-path').textContent = pack;
  document.getElementById('pack').hidden = false;
}
