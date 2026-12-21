'use strict';

// A small fake browser page for the Settings panel scripts: DOM nodes that keep text, classes and
// listeners, a storage object, a clock the test sets, and the shared helpers the panel uses.
// The real webos-settings-network.js and webos-settings.js run inside a vm context.

var fs = require('fs');
var path = require('path');
var vm = require('vm');

var SERVICE = path.join(__dirname, '..', '..');

function makeNode(tag, className, text) {
  var node = { tag: tag, children: [], listeners: {}, textContent: text || '', className: className || '', scrollTop: 0, clientHeight: 0, scrollHeight: 0 };
  node.classList = {
    add: function (name) { if (!node.classList.contains(name)) node.className = (node.className + ' ' + name).trim(); },
    remove: function (name) { node.className = node.className.split(' ').filter(function (c) { return c && c !== name; }).join(' '); },
    toggle: function (name, on) { return on ? node.classList.add(name) : node.classList.remove(name); },
    contains: function (name) { return node.className.split(' ').indexOf(name) !== -1; }
  };
  node.appendChild = function (child) { node.children.push(child); return child; };
  node.addEventListener = function (type, fn) { (node.listeners[type] = node.listeners[type] || []).push(fn); };
  node.scrollIntoView = function () {};
  return node;
}

function makeStorage(initial) {
  var data = Object.assign({}, initial || {});
  return {
    getItem: function (key) { return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null; },
    setItem: function (key, value) { data[key] = String(value); },
    data: data
  };
}

// The /__tweaks/status answer a test gave (an object, null, or a function returning one); the default is bound to loopback with nothing pending
function statusOf(options) {
  var status = typeof options.status === 'function' ? options.status() : options.status;
  return status === undefined ? { bound: '127.0.0.1', bindChoice: { next: '127.0.0.1', restartNeeded: false } } : status;
}

function makeSandbox(options) {
  var nodes = [];
  var windowListeners = {};
  var page = { notices: [], hidden: 0, sent: 0, now: 1000, nodes: nodes, window: null, storage: makeStorage(options.storage) };
  var win = { STREMIO_TWEAKS: options.tweaks };
  win.addEventListener = function (type, fn) { (windowListeners[type] = windowListeners[type] || []).push(fn); };
  win.dispatchEvent = function (event) { (windowListeners[event.type] || []).forEach(function (fn) { fn(event); }); };
  win.__twkSendServiceOverrides = function () { page.sent += 1; };
  win.__twkPanels = { current: function () { return 'settings'; } };
  win.__twkI18n = { t: function (key, params) { return params ? key + ' ' + JSON.stringify(params) : key; }, refresh: function () { return Promise.resolve(); } };
  win.__twkShared = {
    element: function (tag, className, text) {
      var node = makeNode(tag, className, text);
      nodes.push(node);
      return node;
    },
    frame: function () {
      var root = win.__twkShared.element('section');
      return { root: root, label: function () {}, show: function () {}, hide: function () {} };
    },
    notify: function (text, ms) { page.notices.push({ text: text, ms: ms }); },
    hideNotice: function () { page.hidden += 1; },
    fetchJson: function () { return Promise.resolve(statusOf(options)); }
  };
  page.window = win;
  page.key = function (code) {
    (windowListeners.keydown || []).forEach(function (fn) { fn({ type: 'keydown', keyCode: code, repeat: false, preventDefault: function () {}, stopPropagation: function () {} }); });
  };
  var sandbox = {
    window: win,
    location: { hostname: options.hostname || '127.0.0.1' },
    localStorage: page.storage,
    document: {},
    Promise: Promise,
    Array: Array,
    JSON: JSON,
    Date: { now: function () { return page.now; } },
    CustomEvent: function (type, init) { this.type = type; this.detail = init && init.detail; },
    fetch: function () { return Promise.reject(new Error('offline')); },
    requestAnimationFrame: function () {},
    setTimeout: function () { return 0; },
    setInterval: function () { return 0; },
    clearTimeout: function () {}
  };
  page.context = vm.createContext(sandbox);
  return page;
}

function load(page, files) {
  files.forEach(function (name) {
    vm.runInContext(fs.readFileSync(path.join(SERVICE, name), 'utf8'), page.context, { filename: name });
  });
  return page;
}

// Loads the settings scripts and opens the panel once the service status answered (a promise of the page);
// options.status is the /__tweaks/status answer, or a function returning it (default: bound to loopback with nothing pending, null: unreachable); options.files replaces the scripts loaded; rows are found by their label text.
function openSettings(options) {
  var page = load(makeSandbox(options), options.files || ['webos-settings-network.js', 'webos-settings.js']);
  return page.window.__stremioSettings.toggle().then(function () {
    return new Promise(function (resolve) { setImmediate(resolve); });
  }).then(function () { return page; });
}

function row(page, label) {
  var found = page.nodes.filter(function (node) {
    return node.className.indexOf('twk-setting') !== -1 && node.children[0] && node.children[0].textContent === label;
  })[0];
  return found ? { node: found, label: found.children[0], value: found.children[1] } : null;
}

function press(page, label) {
  var target = row(page, label);
  target.node.listeners.click[0]({ stopPropagation: function () {} });
  return target;
}

function savedOverrides(page) {
  return JSON.parse(page.storage.getItem('twk.overrides') || '{}');
}

module.exports = { openSettings: openSettings, row: row, press: press, savedOverrides: savedOverrides, makeSandbox: makeSandbox, load: load, makeStorage: makeStorage };
