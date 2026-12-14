/* The Safari-style address field in the middle of the toolbar. It shows the selected tab's site
(a lock for https, the domain only, like Safari) and opens the tab editor (the full URL, search
suggestions) when clicked. The reload button reloads the selected tab. */

const webviews = require('webviews.js')
const urlParser = require('util/urlParser.js')
const tabEditor = require('navbar/tabEditor.js')

const addressField = {
  container: document.getElementById('address-field'),
  icon: document.getElementById('address-security-icon'),
  text: document.getElementById('address-text'),
  reloadButton: document.getElementById('address-reload-button'),
  setIcon: function (name) {
    addressField.icon.className = 'i carbon:' + name
  },
  update: function () {
    // the tabs of the current task exist only once the session is restored
    if (!window.tabs) {
      return
    }
    const tabId = tabs.getSelected()
    const tab = tabId && tabs.get(tabId)
    if (!tab) {
      return
    }

    const url = tab.url || ''
    const isNewTab = url === '' || url === urlParser.parse('synapse://newtab')

    addressField.container.classList.toggle('is-new-tab', isNewTab)
    addressField.container.classList.toggle('is-insecure', tab.secure === false)
    addressField.reloadButton.hidden = isNewTab

    if (isNewTab) {
      addressField.setIcon('search')
      addressField.text.textContent = l('searchbarPlaceholder')
      addressField.container.title = ''
      return
    }

    if (urlParser.isInternalURL(url)) {
      addressField.setIcon('document')
      addressField.text.textContent = tab.title || urlParser.getSourceURL(url)
    } else {
      let domain = urlParser.getDomain(url)
      if (domain.startsWith('www.') && domain.split('.').length > 2) {
        domain = domain.replace('www.', '')
      }
      addressField.setIcon(tab.secure === false || url.startsWith('http://') ? 'unlocked' : 'locked')
      addressField.text.textContent = domain || url
    }
    addressField.container.title = urlParser.getSourceURL(url)
  },
  initialize: function () {
    addressField.container.addEventListener('click', function (e) {
      if (e.target === addressField.reloadButton) {
        return
      }
      tabEditor.show(tabs.getSelected())
    })

    addressField.reloadButton.title = l('tabMenuReload')
    addressField.reloadButton.addEventListener('click', function (e) {
      e.stopPropagation()
      webviews.callAsync(tabs.getSelected(), 'reload')
    })

    tasks.on('tab-selected', addressField.update)
    tasks.on('tab-updated', function (id, key) {
      if (id === tabs.getSelected() && ['url', 'title', 'secure'].includes(key)) {
        addressField.update()
      }
    })
    webviews.bindEvent('did-navigate', addressField.update)
    webviews.bindEvent('did-navigate-in-page', addressField.update)
  }
}

module.exports = addressField
