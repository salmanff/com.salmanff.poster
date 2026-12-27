/* global freezr, freezrMeta, PosterEditor */

// ── State ────────────────────────────────────────────────────
const App = {
  posts: [],          // local cache
  currentPost: null,  // { _id, title, body, labels, ... }
  editor: null,
  saveTimer: null,
  uploadedFileId: null,  // pending image file id from upload
  isSaving: false,
  isPublishing: false
}

// ── Image file tracking helpers ──────────────────────────────

const PRIVATE_IMG_PREFIX = '/feps/userfiles/' + freezrMeta.appName + '/' + freezrMeta.userId + '/'
const PUBLIC_IMG_PREFIX = '/@' + freezrMeta.userId + '/' + freezrMeta.appName + '.files/'

function extractImageFileIds (html) {
  if (!html) return []
  const div = document.createElement('div')
  div.innerHTML = html
  const ids = []
  div.querySelectorAll('img').forEach(img => {
    const src = (img.getAttribute('src') || '').split('?')[0]
    let id = null
    if (src.startsWith(PRIVATE_IMG_PREFIX)) {
      id = src.slice(PRIVATE_IMG_PREFIX.length)
    } else if (src.startsWith(PUBLIC_IMG_PREFIX)) {
      id = src.slice(PUBLIC_IMG_PREFIX.length)
    }
    if (id && !ids.includes(id)) ids.push(id)
  })
  return ids
}

function escapeRegex (str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// fileTokens are short-lived display credentials — they must never be persisted
// in the db or leak into published bodies. Strip them before any save/publish.
function stripFileTokenFromUrl (url) {
  if (!url) return url
  return url
    .replace(/([?&])fileToken=[^&"'\s]*/g, '$1')
    .replace(/[?&]+(["'\s]|$)/g, '$1')
    .replace(/\?&/g, '?')
}

function stripFileTokens (html) {
  if (!html) return html
  const div = document.createElement('div')
  div.innerHTML = html
  div.querySelectorAll('img, video, audio, source').forEach(el => {
    const src = el.getAttribute('src')
    if (src && src.includes('fileToken=')) el.setAttribute('src', stripFileTokenFromUrl(src))
  })
  return div.innerHTML
}

function rewriteToPublicUrls (html) {
  if (!html) return html
  return stripFileTokens(html).replace(new RegExp(escapeRegex(PRIVATE_IMG_PREFIX), 'g'), PUBLIC_IMG_PREFIX)
}

// Same rewrite for a single bare URL (e.g. mainimgurl) — no HTML parsing.
// The result is a FULL address (https://server/...): it goes into og:image and
// twitter:image, and link previews (Slack, X, ...) ignore a path with no host.
function toPublicImageUrl (url) {
  if (!url) return url
  const pub = stripFileTokenFromUrl(url).replace(PRIVATE_IMG_PREFIX, PUBLIC_IMG_PREFIX)
  return (pub.startsWith('/') && !pub.startsWith('//')) ? window.location.origin + pub : pub
}

function rewriteToPrivateUrls (html) {
  if (!html) return html
  return html.replace(new RegExp(escapeRegex(PUBLIC_IMG_PREFIX), 'g'), PRIVATE_IMG_PREFIX)
}

// Delete orphaned images (those removed from the post body)
async function cleanupOrphanedImages (prevIds, currIds, publishedIds) {
  const removed = prevIds.filter(id => !currIds.includes(id))
  if (!removed.length) return

  const publishedSet = new Set(publishedIds || [])
  let warnCount = 0

  for (const id of removed) {
    if (publishedSet.has(id)) {
      warnCount++
      continue  // can't delete until unpublished
    }
    try {
      await freezr.deleteFile(id)
    } catch (e) {
      console.warn('Could not delete image file', id, e.message)
    }
  }

  if (warnCount) {
    notify(warnCount + ' image(s) are published — unpublish the post first to remove them.', 'error')
  }
}

// ── Init ─────────────────────────────────────────────────────
freezr.initPageScripts = async function () {
  App.editor = new PosterEditor(
    document.getElementById('editor-container'),
    {
      onChange: () => scheduleAutosave(),
      onImageRequest: () => openImageModal()
    }
  )

  attachListeners()

  // Private userfiles URLs need a ?fileToken to display. Auto-tokenize any
  // <img> etc. added to the DOM, and force-refresh periodically so tokens
  // don't expire (~10 min) during a long editing session.
  freezr.utils.observeFileTokens()
  setInterval(() => { freezr.utils.refreshFileTokens({ force: true }) }, 4 * 60 * 1000)

  await loadPosts()
  setStatus('Ready')
}

// ── Data / CRUD ──────────────────────────────────────────────
async function loadPosts () {
  try {
    const results = await freezr.query('posts', {}, { sort: { _date_modified: -1 }, count: 200 })
    App.posts = Array.isArray(results) ? results : []
    renderPostList()
  } catch (e) {
    console.error('loadPosts', e)
    notify('Could not load posts: ' + e.message, 'error')
  }
}

async function createPost () {
  try {
    const data = { title: '', body: '', labels: [], summaryText: '', mainimgurl: '' }
    const result = await freezr.create('posts', data)
    const post = Object.assign({}, data, result)
    App.posts.unshift(post)
    renderPostList()
    openPost(post)
  } catch (e) {
    notify('Could not create post: ' + e.message, 'error')
  }
}

async function saveCurrentPost (opts = {}) {
  const post = App.currentPost
  if (!post || App.isSaving) return
  App.isSaving = true
  setStatus('Saving…')

  const title  = document.getElementById('post-title').value.trim()
  const tags   = document.getElementById('post-tags').value.trim()
  const body   = stripFileTokens(App.editor.getHTML())
  const labels = tags ? tags.split(/\s+/).filter(Boolean) : []

  const prevPicts = post.picts || []
  const currPicts = extractImageFileIds(body)

  const changes = { title, body, labels, picts: currPicts }

  try {
    if (post._id) {
      // updateFields, not update: update REPLACES the whole record and would drop
      // summaryText, mainimgurl, twitterCard and publishedPicts on every save
      await freezr.updateFields('posts', post._id, changes)
    } else {
      const result = await freezr.create('posts', changes)
      post._id = result._id
    }
    Object.assign(post, changes)
    const idx = App.posts.findIndex(p => p._id === post._id)
    if (idx > -1) Object.assign(App.posts[idx], changes)
    else App.posts.unshift(post)

    renderPostList()
    renderMeta()
    setStatus(opts.explicit ? 'Saved' : 'Auto-saved')

    cleanupOrphanedImages(prevPicts, currPicts, post.publishedPicts || [])
  } catch (e) {
    setStatus('Save failed')
    notify('Save error: ' + e.message, 'error')
  } finally {
    App.isSaving = false
  }
}

async function deleteCurrentPost () {
  if (!App.currentPost || !App.currentPost._id) return
  if (!confirm('Delete this post? This cannot be undone.')) return

  try {
    await freezr.delete('posts', App.currentPost._id)
    App.posts = App.posts.filter(p => p._id !== App.currentPost._id)
    App.currentPost = null
    renderPostList()
    showEmptyState()
    notify('Post deleted')
  } catch (e) {
    notify('Delete failed: ' + e.message, 'error')
  }
}

// ── Open / render post ───────────────────────────────────────
function openPost (post) {
  clearTimeout(App.saveTimer)
  App.currentPost = post

  if (!post.picts) {
    post.picts = extractImageFileIds(post.body || '')
  }

  document.getElementById('no-post-selected').style.display = 'none'
  const editorEl = document.getElementById('post-editor')
  editorEl.style.display = 'flex'

  document.getElementById('post-title').value = post.title || ''
  document.getElementById('post-tags').value  = (post.labels || []).join(' ')
  App.editor.setHTML(post.body || '')
  // force: a legacy body saved with an (expired) fileToken would otherwise be
  // skipped by the observer's already-tokenized check
  freezr.utils.refreshFileTokens({ force: true })
  App.editor.focus()

  renderMeta()
  updatePublishButtons()
  highlightSidebar(post._id)
}

function showEmptyState () {
  document.getElementById('no-post-selected').style.display = 'flex'
  document.getElementById('post-editor').style.display = 'none'
}

function renderMeta () {
  const post = App.currentPost
  if (!post) return
  const el = document.getElementById('post-meta')
  const pub = getPublishEntry(post)
  if (pub && pub.granted) {
    const dateStr = new Date(pub._date_published).toLocaleDateString()
    const url = '/' + pub.public_id
    el.innerHTML = 'Published ' + dateStr + ' · <a href="' + url + '" target="_blank">View public post ↗</a>'
  } else {
    const mod = post._date_modified
      ? 'Last saved ' + new Date(post._date_modified).toLocaleString()
      : 'Not yet saved'
    el.textContent = 'Draft · ' + mod
  }
}

function updatePublishButtons () {
  const post = App.currentPost
  if (!post) return
  const pub = getPublishEntry(post)
  const isPublished = !!(pub && pub.granted)
  document.getElementById('btn-unpublish').style.display = isPublished ? '' : 'none'
  document.getElementById('btn-publish').textContent     = isPublished ? 'Re-publish' : 'Publish'
}

// ── Sidebar list ─────────────────────────────────────────────
function renderPostList (filter) {
  const list = document.getElementById('posts-list')
  if (!App.posts.length) {
    list.innerHTML = '<div class="posts-empty">No posts yet. Click "+ New" to start.</div>'
    return
  }
  const q = (filter || document.getElementById('search-input').value || '').toLowerCase()
  const filtered = App.posts.filter(p =>
    !q ||
    (p.title  || '').toLowerCase().includes(q) ||
    (p.labels || []).join(' ').toLowerCase().includes(q)
  )
  if (!filtered.length) {
    list.innerHTML = '<div class="posts-empty">No posts match "' + q + '"</div>'
    return
  }
  list.innerHTML = filtered.map(p => {
    const pub = getPublishEntry(p)
    const isPublished = !!(pub && pub.granted)
    const dateStr = p._date_modified ? relativeDate(p._date_modified) : ''
    const active  = App.currentPost && App.currentPost._id === p._id ? ' active' : ''
    return (
      '<div class="post-item' + active + '" data-id="' + (p._id || '') + '">' +
        '<div class="post-item-title">' + escHtml(p.title || 'Untitled') + '</div>' +
        '<div class="post-item-meta">' +
          '<span class="post-status ' + (isPublished ? 'published' : 'draft') + '">' +
            (isPublished ? '● Published' : '○ Draft') +
          '</span>' +
          '<span class="post-date">' + dateStr + '</span>' +
        '</div>' +
      '</div>'
    )
  }).join('')
}

function highlightSidebar (id) {
  document.querySelectorAll('.post-item').forEach(el => {
    el.classList.toggle('active', el.dataset.id === id)
  })
}

// ── Autosave ─────────────────────────────────────────────────
function scheduleAutosave () {
  clearTimeout(App.saveTimer)
  setStatus('Unsaved…')
  App.saveTimer = setTimeout(() => saveCurrentPost(), 3000)
}

// ── Publish ──────────────────────────────────────────────────
function openPublishModal () {
  const post = App.currentPost
  if (!post) return

  const pub = getPublishEntry(post)
  document.getElementById('publish-modal-title').textContent =
    (pub && pub.granted) ? 'Re-publish Post' : 'Publish Post'

  const currentBody = App.editor.getHTML() || ''

  document.getElementById('publish-summary').value =
    post.summaryText || stripTags(currentBody).slice(0, 300)
  const imgUrl = post.mainimgurl || stripFileTokenFromUrl(firstImageSrc(currentBody)) || ''
  document.getElementById('publish-image-url').value = imgUrl
  document.getElementById('publish-twitter-card').value =
    TWITTER_CARDS.includes(post.twitterCard)
      ? post.twitterCard
      : (imgUrl ? 'summary_large_image' : 'summary')

  // Admin / publisher users may choose the public address. A live post keeps the
  // address it has: publishing it under another one would leave the old copy behind.
  const isLive = !!(pub && pub.granted)
  const urlInput = document.getElementById('publish-public-id')
  document.getElementById('publish-url-group').style.display = canChoosePublicId() ? '' : 'none'
  urlInput.value = (pub && pub.public_id) ||
    suggestedPublicId(document.getElementById('post-title').value)
  urlInput.readOnly = isLive
  document.getElementById('publish-url-hint').textContent = isLive
    ? 'This post is live at this address. Unpublish it first to change the address.'
    : 'The post will be at ' + window.location.origin + '/<address>. Blank uses @' +
      freezrMeta.userId + '/' + freezrMeta.appName + '.posts/<post id>.'

  const now = new Date()
  const localISO = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString().slice(0, 16)
  document.getElementById('publish-date').value =
    (pub && pub._date_published)
      ? toDatetimeLocal(pub._date_published)
      : localISO

  document.getElementById('publish-status-msg').textContent = ''
  document.getElementById('publish-status-msg').className   = 'publish-status-msg'
  document.getElementById('btn-confirm-publish').disabled   = false

  document.getElementById('publish-modal').style.display = 'flex'
}

async function confirmPublish () {
  const post = App.currentPost
  if (!post || !post._id) {
    notify('Please save the post first.', 'error')
    return
  }

  const statusEl = document.getElementById('publish-status-msg')
  const fail = (msg) => {
    statusEl.textContent = msg
    statusEl.className   = 'publish-status-msg error'
    document.getElementById('btn-confirm-publish').disabled = false
  }

  const summary     = document.getElementById('publish-summary').value.trim()
  // published meta (og:image etc.) must use the public, token-free URL form
  const mainimgurl  = toPublicImageUrl(document.getElementById('publish-image-url').value.trim())
  const cardChoice  = document.getElementById('publish-twitter-card').value
  const twitterCard = TWITTER_CARDS.includes(cardChoice) ? cardChoice : 'summary'
  const pubDateVal  = document.getElementById('publish-date').value
  const pubDate     = pubDateVal ? new Date(pubDateVal).getTime() : Date.now()

  // Public address: a live post keeps its own; otherwise an admin / publisher may
  // choose one; undefined lets the server assign @user/app.posts/<id>.
  const pub = getPublishEntry(post)
  const isLive = !!(pub && pub.granted)
  let publicid = (pub && pub.public_id) || undefined
  if (!isLive && canChoosePublicId()) {
    publicid = cleanPublicId(document.getElementById('publish-public-id').value) || undefined
    if (publicid && /[?#%]/.test(publicid)) {
      return fail('The public address cannot contain ? # or %.')
    }
  }

  statusEl.textContent = 'Publishing…'
  statusEl.className   = 'publish-status-msg'
  document.getElementById('btn-confirm-publish').disabled = true

  try {
    // 0. A chosen address must be free BEFORE anything is changed. (The server
    //    refuses a taken one too, but only after the images are already shared.)
    if (publicid && !isLive && await publicIdTakenByAnother(publicid, post._id)) {
      return fail('That public address is already in use. Please choose another.')
    }

    // 1. Save latest content first
    clearTimeout(App.saveTimer)
    await saveCurrentPost()

    // 2. Share each embedded image file publicly
    const bodyToPublish = stripFileTokens(App.editor.getHTML())
    const publishedImageIds = extractImageFileIds(bodyToPublish)
    const existingPublished = post.publishedPicts || []
    const mergedPublished = Array.from(new Set([...existingPublished, ...publishedImageIds]))

    for (const imageId of publishedImageIds) {
      try {
        await freezr.perms.shareRecords(imageId, {
          name:     'publish_images',
          table_id: 'com.salmanff.poster.files',
          grantees: ['_public'],
          action:   'grant',
          doNotList: true
        })
      } catch (e) {
        console.warn('Could not publish image', imageId, e.message)
      }
    }

    // 3. Write everything the public copy is made from, in ONE partial update.
    //    The server copies the stored record when it is shared, so title, summary
    //    etc. must be on the record at that moment. (updateFields, never update:
    //    update replaces the whole record and drops every field not passed.)
    const published = {
      title:          document.getElementById('post-title').value.trim(),
      body:           rewriteToPublicUrls(bodyToPublish),
      labels:         document.getElementById('post-tags').value.trim().split(/\s+/).filter(Boolean),
      summaryText:    summary,
      mainimgurl:     mainimgurl,
      twitterCard:    twitterCard,
      picts:          publishedImageIds,
      publishedPicts: mergedPublished
    }
    await freezr.updateFields('posts', post._id, published)
    Object.assign(post, published)
    App.editor.setHTML(published.body)

    // 4. Share post publicly (server copies the record to the public DB)
    const shareResult = await freezr.perms.shareRecords(post._id, {
      name:     'publish_posts',
      table_id: 'com.salmanff.poster.posts',
      grantees: ['_public'],
      action:   'grant',
      publicid: publicid,
      pubDate:  pubDate
    })

    // 5. Update local cache
    if (!post._accessibles) post._accessibles = []
    const idx = post._accessibles.findIndex(a => a.permission_name === 'publish_posts')
    const entry = {
      grantee:          '_public',
      permission_name:  'publish_posts',
      granted:          true,
      public_id:        (shareResult && shareResult._publicid) || publicid ||
                        ('@' + freezrMeta.userId + '/' + freezrMeta.appName + '.posts/' + post._id),
      _date_published:  pubDate
    }
    if (idx > -1) post._accessibles[idx] = entry
    else post._accessibles.push(entry)

    statusEl.textContent = 'Published! ✓'
    statusEl.className   = 'publish-status-msg success'

    renderMeta()
    updatePublishButtons()
    renderPostList()

    setTimeout(() => closeModal('publish-modal'), 1200)
    notify('Post published successfully!', 'success')
  } catch (e) {
    console.error('publish', e)
    const msg = e.message || 'Unknown error'
    if (msg.toLowerCase().includes('permission') || msg.toLowerCase().includes('grant')) {
      statusEl.textContent = 'Permission not granted. Go to Settings → App Permissions and grant "publish_posts", then try again.'
    } else {
      statusEl.textContent = 'Error: ' + msg
    }
    statusEl.className = 'publish-status-msg error'
    document.getElementById('btn-confirm-publish').disabled = false
  }
}

async function unpublishPost () {
  const post = App.currentPost
  if (!post || !post._id) return
  if (!confirm('Unpublish this post? It will no longer be publicly visible.')) return

  try {
    // Unshare each published image
    for (const imageId of (post.publishedPicts || [])) {
      try {
        await freezr.perms.shareRecords(imageId, {
          name:     'publish_images',
          table_id: 'com.salmanff.poster.files',
          grantees: ['_public'],
          action:   'deny'
        })
      } catch (e) {
        console.warn('Could not unpublish image', imageId, e.message)
      }
    }

    await freezr.perms.shareRecords(post._id, {
      name:     'publish_posts',
      table_id: 'com.salmanff.poster.posts',
      grantees: ['_public'],
      action:   'deny'
    })

    // Rewrite body URLs back to private form
    if (post.body) {
      const privateBody = rewriteToPrivateUrls(post.body)
      await freezr.updateFields('posts', post._id, { body: privateBody, publishedPicts: [] })
      post.body = privateBody
      App.editor.setHTML(privateBody)
    } else {
      await freezr.updateFields('posts', post._id, { publishedPicts: [] })
    }

    if (post._accessibles) {
      const idx = post._accessibles.findIndex(a => a.permission_name === 'publish_posts')
      if (idx > -1) post._accessibles[idx].granted = false
    }
    post.publishedPicts = []

    renderMeta()
    updatePublishButtons()
    renderPostList()
    notify('Post unpublished.')
  } catch (e) {
    notify('Unpublish failed: ' + e.message, 'error')
  }
}

// ── File name helpers ────────────────────────────────────────
function sanitizeFileName (name) {
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot) : ''
  const base = dot > 0 ? name.slice(0, dot) : name
  const clean = base
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9_\-]/g, '')
  return (clean || 'image') + ext.toLowerCase()
}

function renameFile (file) {
  const safeName = sanitizeFileName(file.name)
  if (safeName === file.name) return file
  return new File([file], safeName, { type: file.type })
}

// ── Image modal ──────────────────────────────────────────────
function openImageModal () {
  App.uploadedFileId = null
  document.getElementById('upload-preview').innerHTML = ''
  document.getElementById('image-file-input').value = ''
  document.getElementById('image-url-input').value  = ''
  switchTab('upload')
  document.getElementById('image-modal').style.display = 'flex'
}

async function insertImage () {
  const activeTab = document.querySelector('.tab-btn.active').dataset.tab

  if (activeTab === 'url') {
    const url = document.getElementById('image-url-input').value.trim()
    if (!url) { notify('Please enter an image URL', 'error'); return }
    App.editor.insertImageUrl(url)
    closeModal('image-modal')
    return
  }

  // upload tab
  const rawFile = document.getElementById('image-file-input').files[0]
  if (!rawFile) { notify('Please choose a file', 'error'); return }

  document.getElementById('btn-insert-image').disabled = true
  document.getElementById('btn-insert-image').textContent = 'Uploading…'

  try {
    const file = renameFile(rawFile)
    const result = await freezr.upload(file)
    if (!result || !result._id) throw new Error('Upload failed')

    // tokenized so it displays immediately; the token is stripped again on save
    const url = await freezr.utils.tokenizedFileUrl(result._id)

    App.editor.insertImageUrl(url)
    closeModal('image-modal')
    scheduleAutosave()
    notify('Image inserted')
  } catch (e) {
    notify('Upload failed: ' + e.message, 'error')
  } finally {
    document.getElementById('btn-insert-image').disabled = false
    document.getElementById('btn-insert-image').textContent = 'Insert'
  }
}

function previewImageFile (file) {
  const reader = new FileReader()
  reader.onload = ev => {
    document.getElementById('upload-preview').innerHTML =
      '<img src="' + ev.target.result + '" alt="preview" style="max-width:100%;border-radius:6px;margin-top:8px">'
  }
  reader.readAsDataURL(file)
}

function switchTab (tab) {
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab))
  document.getElementById('img-tab-upload').style.display = tab === 'upload' ? 'flex' : 'none'
  document.getElementById('img-tab-url').style.display    = tab === 'url'    ? 'flex' : 'none'
}

// ── Publish helpers ──────────────────────────────────────────
const TWITTER_CARDS = ['summary', 'summary_large_image']

// The server only accepts an address outside @user/app... from these users
function canChoosePublicId () {
  return !!(freezrMeta.adminUser || freezrMeta.publisherUser)
}

// e.g. "2026-12-27-My-first-post" — today's date plus the first words of the title
function suggestedPublicId (title) {
  const d = new Date()
  const words = (title || '').replace(/[^\p{L}\p{N}\s]/gu, '').trim().split(/\s+/).filter(Boolean).slice(0, 7)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate(), ...words].join('-')
}

function cleanPublicId (raw) {
  return (raw || '').trim().replace(/^\/+|\/+$/g, '').replace(/\s+/g, '-')
}

async function publicIdTakenByAnother (publicid, postId) {
  try {
    const res = await freezr.publicquery({ q: { _id: publicid }, count: 1 })
    const found = res && res.results && res.results[0]
    return !!found && !String(found._original_id || '').endsWith(postId)
  } catch (e) {
    console.warn('Could not check the public address', e.message)
    return false // the server still refuses an address that is taken
  }
}

// ── Helpers ──────────────────────────────────────────────────
function getPublishEntry (post) {
  if (!post || !post._accessibles) return null
  return post._accessibles.find(a => a.permission_name === 'publish_posts') || null
}

function setStatus (msg) {
  document.getElementById('status-text').textContent = msg
}

function closeModal (id) {
  document.getElementById(id).style.display = 'none'
}

function notify (msg, type) {
  const el = document.getElementById('notification')
  el.textContent = msg
  el.className   = 'notification' + (type ? ' ' + type : '')
  el.style.display = 'block'
  clearTimeout(App._notifyTimer)
  App._notifyTimer = setTimeout(() => { el.style.display = 'none' }, 3500)
}

function escHtml (str) {
  return String(str)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;')
}

function stripTags (html) {
  const d = document.createElement('div')
  d.innerHTML = html
  return d.textContent || ''
}

function firstImageSrc (html) {
  const d = document.createElement('div')
  d.innerHTML = html
  const img = d.querySelector('img')
  return img ? (img.getAttribute('src') || '') : ''
}

function relativeDate (ts) {
  const diff = Date.now() - ts
  const mins = Math.floor(diff / 60000)
  if (mins < 1)   return 'just now'
  if (mins < 60)  return mins + 'm ago'
  const hrs = Math.floor(mins / 60)
  if (hrs < 24)   return hrs + 'h ago'
  const days = Math.floor(hrs / 24)
  if (days < 7)   return days + 'd ago'
  return new Date(ts).toLocaleDateString()
}

function toDatetimeLocal (ts) {
  const d = new Date(ts)
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

// ── Event listeners ──────────────────────────────────────────
function attachListeners () {
  // sidebar toggle
  document.getElementById('btn-sidebar-toggle').addEventListener('click', () => {
    document.getElementById('sidebar').classList.toggle('hidden')
  })

  // new post
  document.getElementById('btn-new-post').addEventListener('click', createPost)

  // save
  document.getElementById('btn-save').addEventListener('click', () => saveCurrentPost({ explicit: true }))

  // delete
  document.getElementById('btn-delete').addEventListener('click', deleteCurrentPost)

  // publish / unpublish
  document.getElementById('btn-publish').addEventListener('click', openPublishModal)
  document.getElementById('btn-unpublish').addEventListener('click', unpublishPost)

  // title / tags → trigger autosave
  document.getElementById('post-title').addEventListener('input', scheduleAutosave)
  document.getElementById('post-tags').addEventListener('input', scheduleAutosave)

  // sidebar post click
  document.getElementById('posts-list').addEventListener('click', e => {
    const item = e.target.closest('.post-item')
    if (!item) return
    const id   = item.dataset.id
    const post = App.posts.find(p => p._id === id)
    if (post) openPost(post)
  })

  // search
  document.getElementById('search-input').addEventListener('input', e => {
    renderPostList(e.target.value)
  })

  // image modal
  document.getElementById('image-modal-backdrop').addEventListener('click', () => closeModal('image-modal'))
  document.getElementById('btn-cancel-image').addEventListener('click', () => closeModal('image-modal'))
  document.getElementById('btn-insert-image').addEventListener('click', insertImage)

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab))
  })

  document.getElementById('image-file-input').addEventListener('change', e => {
    const file = e.target.files[0]
    if (file) previewImageFile(file)
  })

  // drag-and-drop on the drop zone
  const dropZone = document.querySelector('.file-drop-zone')
  dropZone.addEventListener('dragover', e => {
    e.preventDefault()
    dropZone.classList.add('drag-over')
  })
  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('drag-over')
  })
  dropZone.addEventListener('drop', e => {
    e.preventDefault()
    dropZone.classList.remove('drag-over')
    const file = e.dataTransfer.files[0]
    if (!file || !file.type.startsWith('image/')) {
      notify('Please drop an image file', 'error')
      return
    }
    const input = document.getElementById('image-file-input')
    const dt = new DataTransfer()
    dt.items.add(file)
    input.files = dt.files
    previewImageFile(file)
  })

  // publish modal
  document.getElementById('publish-modal-backdrop').addEventListener('click', () => closeModal('publish-modal'))
  document.getElementById('btn-cancel-publish').addEventListener('click', () => closeModal('publish-modal'))
  document.getElementById('btn-confirm-publish').addEventListener('click', confirmPublish)

  // keyboard shortcuts
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault()
      saveCurrentPost({ explicit: true })
    }
    if (e.key === 'Escape') {
      closeModal('image-modal')
      closeModal('publish-modal')
    }
  })
}