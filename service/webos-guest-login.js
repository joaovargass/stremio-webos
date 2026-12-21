// Guest login on the TV account screen. The Vidaa login chunk only offers Link Account,
// while Home, search and details stay behind isAuthenticated() until a profile key exists.
(function () {
    var shared = window.__twkShared;
    var GUEST_KEY = 'guest-local-session';
    var SAVED = 'twk.guest.saved';
    var SAVED_PROFILE = 'twk.guest.savedProfile';
    var SAVED_LIBRARY = 'twk.guest.savedLibrary';
    // One slot for a replaced account's backup. No code path reads it back into a profile.
    var ORPHAN = 'twk.guest.orphan';
    var BACKUP_KEYS = [SAVED, SAVED_PROFILE, SAVED_LIBRARY];
    var PROTECTED_KEYS = BACKUP_KEYS.concat([ORPHAN]);
    var LIBRARY = 'library_recent';
    var EMPTY_LIBRARY = '{"items":{}}';
    var writing = false;
    var storageWrapped = false;

    function t(key, vars) {
        return window.__twkI18n.t(key, vars);
    }

    function parseJson(text, fallback) {
        try {
            var value = JSON.parse(text || 'null');
            return value && typeof value === 'object' ? value : fallback;
        } catch (_e) {
            return fallback;
        }
    }

    function emptyProfile() {
        return { auth: null, settings: {}, searchHistory: [], newVideos: {} };
    }

    function readProfile() {
        var saved = null;
        try { saved = parseJson(localStorage.getItem('profile'), null); } catch (_e) {}
        return saved || emptyProfile();
    }

    function realAuth(auth) {
        return !!(auth && auth.key && auth.key !== GUEST_KEY);
    }

    function isGuestProfile(profile) {
        return !!(profile && profile.auth && profile.auth.key === GUEST_KEY);
    }

    function isGuest() {
        return isGuestProfile(readProfile());
    }

    function guestUser() {
        return {
            _id: 'guest',
            email: 'guest@localhost.invalid',
            fbId: null,
            avatar: null,
            dateRegistered: '2020-01-01T00:00:00.000Z',
            lastModified: '2020-01-01T00:00:00.000Z'
        };
    }

    function guestProfile(settings) {
        var copy = {};
        if (settings && typeof settings === 'object') {
            try { copy = JSON.parse(JSON.stringify(settings)); } catch (_e) { copy = {}; }
        }
        return {
            auth: { key: GUEST_KEY, user: guestUser() },
            settings: copy,
            searchHistory: [],
            newVideos: {},
            guest: true
        };
    }

    function writeItem(key, value) {
        writing = true;
        try {
            localStorage.setItem(key, value);
            return localStorage.getItem(key) === value;
        } catch (_e) {
            if (shared && shared.logStorageWriteFailure) shared.logStorageWriteFailure();
            return false;
        } finally {
            writing = false;
        }
    }

    function removeItem(key) {
        writing = true;
        try { localStorage.removeItem(key); } catch (_e) {}
        writing = false;
    }

    function readStore(key) {
        try { return localStorage.getItem(key); } catch (_e) { return null; }
    }

    function notify(key) {
        if (shared && shared.notify) shared.notify(t(key), 4000);
    }

    function go(hash) {
        location.hash = hash;
        location.reload();
    }

    function isBackupKey(key) {
        return PROTECTED_KEYS.indexOf(key) !== -1;
    }

    function userId(profile) {
        var user = profile && profile.auth && profile.auth.user;
        var id = user && user._id;
        return id == null || id === '' ? null : String(id);
    }

    function authKey(profile) {
        var key = profile && profile.auth && profile.auth.key;
        return key ? String(key) : '';
    }

    function accountId(profile) {
        return userId(profile) || authKey(profile);
    }

    // The user id identifies the account; the auth key rotates between sign-ins of the same user.
    function sameAccount(left, right) {
        if (userId(left) && userId(right)) return userId(left) === userId(right);
        if (authKey(left) && authKey(right)) return authKey(left) === authKey(right);
        return accountId(left) === accountId(right);
    }

    function libraryText(value) {
        if (value == null || value === '') return EMPTY_LIBRARY;
        return typeof value === 'string' ? value : JSON.stringify(value);
    }

    function libraryEmpty(text) {
        var parsed = parseJson(text, null);
        return !text || !!(parsed && parsed.items && Object.keys(parsed.items).length === 0);
    }

    function liveLibraryEmpty() {
        return libraryEmpty(readStore(LIBRARY));
    }

    function packedRecord(profile, library) {
        return { accountId: accountId(profile), profile: profile, library: libraryText(library) };
    }

    function readBackup() {
        var packed = parseJson(readStore(SAVED), null);
        var profile = packed && packed.profile ? packed.profile : parseJson(readStore(SAVED_PROFILE), null);
        if (!profile) return null;
        return packedRecord(profile, packed && packed.profile ? packed.library : readStore(SAVED_LIBRARY));
    }

    function writeBackup(record) {
        if (!record || !record.profile) return false;
        if (!writeItem(SAVED, JSON.stringify(packedRecord(record.profile, record.library)))) return false;
        removeItem(SAVED_PROFILE);
        removeItem(SAVED_LIBRARY);
        return true;
    }

    // A signed-out profile is never restored: signing out ends the previous session.
    function restoreAllowed(live, backup) {
        if (!backup) return false;
        if (isGuestProfile(live)) return true;
        return realAuth(live.auth) && sameAccount(live, backup.profile) && liveLibraryEmpty();
    }

    function adoptLiveAccount(profile) {
        var backup = readBackup();
        if (!backup || !realAuth(profile && profile.auth)) return true;
        if (sameAccount(backup.profile, profile)) return true;
        // The current library may still belong to the account being replaced.
        return writeBackup(packedRecord(profile, EMPTY_LIBRARY));
    }

    // The live library is saved only when it can belong to the profile being saved.
    function snapshotLibrary(profile, existing) {
        if (existing && !sameAccount(existing.profile, profile)) return EMPTY_LIBRARY;
        if (existing && liveLibraryEmpty()) return existing.library;
        return readStore(LIBRARY);
    }

    function snapshotViewerData(profile) {
        var real = realAuth(profile.auth);
        var existing = real ? readBackup() : null;
        if (real && !writeBackup(packedRecord(profile, snapshotLibrary(profile, existing)))) return false;
        return writeItem(LIBRARY, EMPTY_LIBRARY);
    }

    function restoreViewerData() {
        var backup = readBackup();
        if (!backup) return true;
        if (!restoreAllowed(readProfile(), backup)) return false;
        if (!writeItem('profile', JSON.stringify(backup.profile))) return false;
        if (!writeItem(LIBRARY, libraryText(backup.library))) return false;
        removeItem(SAVED);
        removeItem(SAVED_PROFILE);
        removeItem(SAVED_LIBRARY);
        return true;
    }

    function recoverLeftoverBackup() {
        var backup = readBackup();
        var live = backup ? readProfile() : null;
        if (!backup || !realAuth(live.auth)) return;
        if (sameAccount(live, backup.profile)) {
            if (liveLibraryEmpty()) writeItem(LIBRARY, libraryText(backup.library));
        } else adoptLiveAccount(live);
    }

    function enterGuest() {
        var profile = readProfile();
        if (isGuestProfile(profile)) {
            go('#/home');
            return;
        }
        if (!snapshotViewerData(profile)) {
            notify('login.guestFailed');
            return;
        }
        if (!writeItem('profile', JSON.stringify(guestProfile(profile.settings)))) {
            restoreViewerData();
            notify('login.guestFailed');
            return;
        }
        go('#/home');
    }

    function exitGuest() {
        if (isGuest() && !restoreViewerData()) {
            notify('login.guestFailed');
            return;
        }
        go('#/login');
    }

    function backupSnapshot() {
        return PROTECTED_KEYS.map(function (key) { return { key: key, value: readStore(key) }; });
    }

    // Removals run first so the freed space is available to the writes.
    function restoreSnapshot(rows) {
        rows.forEach(function (row) { if (row.value == null) removeItem(row.key); });
        rows.forEach(function (row) { if (row.value != null) writeItem(row.key, row.value); });
    }

    // A backup that cannot be replaced never reaches the new account. A backup holding library items
    // moves to the single orphan slot (replacing an older orphan); one without items is dropped.
    // Returns 'none' (nothing worth keeping), 'kept' or 'lost' (the orphan could not be written).
    function orphanBackup() {
        var backup = readBackup();
        var kept = !!backup && !libraryEmpty(backup.library);
        var text = kept ? JSON.stringify(packedRecord(backup.profile, backup.library)) : '';
        BACKUP_KEYS.forEach(removeItem);
        if (!kept) return 'none';
        return writeItem(ORPHAN, text) ? 'kept' : 'lost';
    }

    function guardedProfileSet(originalSet, key, value) {
        var snapshot = backupSnapshot();
        var outcome = adoptLiveAccount(parseJson(value, null)) ? 'none' : orphanBackup();
        if (outcome === 'kept') notify('login.backupKept');
        if (outcome === 'lost') notify('login.backupLost');
        try {
            return originalSet(key, value);
        } catch (error) {
            restoreSnapshot(snapshot);
            throw error;
        }
    }

    function wrapStorage() {
        if (storageWrapped || !window.localStorage) return;
        var originalSet = localStorage.setItem.bind(localStorage);
        var originalRemove = localStorage.removeItem.bind(localStorage);
        var originalKey = localStorage.key.bind(localStorage);
        localStorage.setItem = function (key, value) {
            if (!writing && key === 'profile') return guardedProfileSet(originalSet, key, value);
            return originalSet(key, value);
        };
        localStorage.removeItem = function (key) {
            if (!writing && isBackupKey(key)) return;
            return originalRemove(key);
        };
        localStorage.clear = function () {
            var keys = [];
            var i;
            var name;
            for (i = 0; i < localStorage.length; i++) {
                name = originalKey(i);
                if (name != null && !isBackupKey(name)) keys.push(name);
            }
            for (i = 0; i < keys.length; i++) originalRemove(keys[i]);
        };
        storageWrapped = true;
    }

    function start() {
        wrapStorage();
        recoverLeftoverBackup();
    }

    window.__twkGuest = {
        active: isGuest,
        enter: enterGuest,
        exit: exitGuest
    };

    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
