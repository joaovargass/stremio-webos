// Netflix-like shell over the Stremio screens it replaces: a slim left menu that expands when focused (Search, Home,
// Series, Movies, My List, Settings) and a content area where webos-home.js draws Home, Series, Movies, My List and
// title details, and webos-search.js the search. The Stremio routes stay the same (#/, #/home, #/discover/series,
// #/discover/movie, #/library, #/search, #/detail/<type>/<id>), so the router and Back keep working; while the layer
// shows, it owns the arrows, OK and Back, and the Stremio screen under it is hidden.
(function () {
    var config = (window.STREMIO_TWEAKS || {}).netflix || {};
    var shared = window.__twkShared;
    var element = shared.element;
    var t = window.__twkI18n.t;
    var KEYS = { left: 37, up: 38, right: 39, down: 40, enter: 13, back: 461, escape: 27 };
    // Menu entry -> name in the shared icon table (webos-icons.js, Lucide)
    var ICONS = { search: 'search', home: 'home-outline', series: 'series-outline', movie: 'movies', mylist: 'add', settings: 'settings', tweaks: 'filters' };
    var MENU = [
        { id: 'search', route: '/search' },
        { id: 'home', route: '/home' },
        { id: 'series', route: '/discover/series' },
        { id: 'movie', route: '/discover/movie' },
        { id: 'mylist', route: '/library' },
        { id: 'settings', route: '/settings' },
        { id: 'tweaks', panel: true }
    ];
    var root = null;
    var menu = null;
    var content = null;
    var screen = null;
    var menuFocus = 1;
    var menuOpen = false;

    function screenOf(hash) {
        // Which of the replaced screens a route shows, with its parameters, or null for a Stremio screen the layer leaves alone
        var route = String(hash || '').split('?')[0];
        var details = /^#\/detail\/(movie|series)\/([^/]+)$/.exec(route);
        if (details) return { name: 'details', params: { type: details[1], id: decodeURIComponent(details[2]) }, key: 'details:' + details[2] };
        var name = /^#\/?(home)?$/.test(route) ? 'home' : /^#\/discover\/series/.test(route) ? 'series' : /^#\/discover\/movie/.test(route) ? 'movie' : /^#\/library/.test(route) ? 'mylist' : /^#\/search/.test(route) ? 'search' : null;
        return name ? { name: name, params: {}, key: name } : null;
    }

    function enabled() {
        // The layer follows its switch in Settings at once
        return config.enabled !== false;
    }

    function icon(name) {
        // One menu icon from the shared table, drawn in the text colour
        var def = window.__twkIcons[name];
        var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', def.viewBox);
        svg.setAttribute('class', 'twk-nf-icon');
        svg.setAttribute('aria-hidden', 'true');
        def.paths.forEach(function (part) {
            var shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            shape.setAttribute('d', part.d);
            Object.keys(part.style).forEach(function (key) { shape.style.setProperty(key, part.style[key]); });
            svg.appendChild(shape);
        });
        return svg;
    }

    function build() {
        // The layer, its menu and the content area, built once
        root = document.body.appendChild(element('div', 'twk-nf'));
        menu = root.appendChild(element('nav', 'twk-nf-menu'));
        MENU.forEach(function (item, i) {
            var entry = menu.appendChild(element('div', 'twk-nf-menu-item'));
            entry.appendChild(icon(ICONS[item.id]));
            item.label = entry.appendChild(element('span', 'twk-nf-menu-label'));
            item.node = entry;
            entry.addEventListener('mouseenter', function () { setMenuFocus(i, true); });
            entry.addEventListener('click', function (e) { e.stopPropagation(); choose(i); });
        });
        content = root.appendChild(element('main', 'twk-nf-content'));
        content.addEventListener('mouseenter', function () { setMenuOpen(false); });
    }

    function paintMenu() {
        // Labels in the interface language, the focused item and the item of the current screen
        var current = screen && screen.name;
        MENU.forEach(function (item, i) {
            item.label.textContent = t('netflix.menu.' + item.id);
            item.node.classList.toggle('twk-focus', menuOpen && i === menuFocus);
            item.node.classList.toggle('twk-nf-current', item.id === current);
        });
        root.classList.toggle('twk-nf-menu-open', menuOpen);
    }

    function setMenuOpen(open) {
        // The menu expands while it has the focus; the content keeps its own focus for when it comes back
        menuOpen = open;
        if (open) MENU.forEach(function (item, i) { if (screen && item.id === screen.name) menuFocus = i; });
        if (screen && screen.focusChanged) screen.focusChanged(!open);
        paintMenu();
    }

    function setMenuFocus(index, open) {
        // Move the menu focus, opening the menu when the pointer reaches it
        menuFocus = Math.max(0, Math.min(MENU.length - 1, index));
        if (open && !menuOpen) return setMenuOpen(true);
        paintMenu();
    }

    function choose(index) {
        // Go to the screen of a menu item through the app router, so Back keeps working
        var item = MENU[index];
        setMenuOpen(false);
        // The tweak settings are a panel over the current screen, the same one the yellow key opens
        if (item.panel) return window.__stremioSettings && window.__stremioSettings.toggle();
        if (screen && item.id === screen.name) return;
        window.__stremioDoctor.navigate(item.route);
    }

    function show(target) {
        // Draw a screen in the content area and hide the Stremio screen under the layer
        if (!root) build();
        document.documentElement.setAttribute('data-twk-netflix', 'on');
        if (!screen || screen.key !== target.key) {
            if (screen && screen.destroy) screen.destroy();
            content.textContent = '';
            screen = window.__twkScreens.create(target.name, content, { openMenu: function () { setMenuOpen(true); } }, target.params);
            screen.key = target.key;
            screen.name = target.name;
        }
        setMenuOpen(false);
    }

    function hide() {
        // Give the screen back to Stremio and stop whatever the layer was playing
        document.documentElement.removeAttribute('data-twk-netflix');
        if (screen && screen.destroy) screen.destroy();
        screen = null;
        if (content) content.textContent = '';
    }

    function onRoute() {
        // Each route change decides whether the layer shows and which screen it draws
        var target = enabled() ? screenOf(location.hash) : null;
        if (target) show(target);
        else if (screen) hide();
    }

    function onKey(e) {
        // While the layer shows and no panel is open, it owns the arrows, OK and Back; colour keys go to their tweaks
        if (!screen || window.__twkPanels.current()) return;
        var code = e.keyCode;
        if ([KEYS.left, KEYS.up, KEYS.right, KEYS.down, KEYS.enter, KEYS.back, KEYS.escape].indexOf(code) === -1) return;
        if (menuOpen && (code === KEYS.back || code === KEYS.escape)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (menuOpen) return menuKey(code, e.repeat);
        screen.onKey(code, e.repeat);
    }

    function menuKey(code, repeat) {
        // Up and Down walk the menu, OK opens a screen, Right goes back to the content
        if (code === KEYS.up) return setMenuFocus(menuFocus - 1);
        if (code === KEYS.down) return setMenuFocus(menuFocus + 1);
        if (code === KEYS.right) return setMenuOpen(false);
        if (code === KEYS.enter && !repeat) choose(menuFocus);
    }

    shared.whenCoreReady(function () {
        window.__twkI18n.refresh().then(function () {
            window.addEventListener('keydown', onKey, true);
            window.addEventListener('historyChange', onRoute);
            window.addEventListener('hashchange', onRoute);
            window.addEventListener('twk-setting-changed', function (e) { if (e.detail.key === 'netflix.enabled') onRoute(); });
            onRoute();
        });
    });

    window.__twkLayer = { screenOf: screenOf, refresh: onRoute };
})();
