DEVICE ?= tv
TIZEN ?= $(HOME)/.local/share/target-sdks/tizen-studio/tools/ide/bin/tizen
TIZEN_PROFILE ?=
SAMSUNG_STAGE := build/samsung
SAMSUNG_DIST := dist
SAMSUNG_WGT_FILES := config.xml index.html shell.js shell-keys.js shell.css icon.png
SERVER_VERSION = 4.20.17
# SHA-256 of dl.strem.io/server/v$(SERVER_VERSION)/webos/server.js as downloaded (before patch-webos-server.py).
# An empty value is refused unless ALLOW_UNVERIFIED=1. Environment values do not override these pins.
SERVER_DOWNLOAD_SHA256 := ecef1b5a4f67f5fd94ffc0c39e7567d6a6efdd46849ea7a2da48ccc84bd49c1d
VIDAA_REF = 208d437e5138adff0865443a2a88c4fcee84ece6
# SHA-256 of the $(VIDAA_REPO) tarball after the redirect to codeload (curl -L), as saved by the recipe below.
VIDAA_SHA256 := 1882d5aee965f7ee18353b5977ced335f05257751e83f4adc7516c5f74415bd2
ALLOW_UNVERIFIED ?=
VIDAA_REPO = https://github.com/NoobyGains/stremio-vidaa-tv/archive/$(VIDAA_REF).tar.gz
TWEAKS = tweaks.json webos-ui.css webos-skin.css webos-compat.js webos-shared.js webos-lan-pair.js webos-guest-login.js webos-shell-bridge.js webos-icons.js webos-i18n.js webos-i18n-pt.js webos-profiles.js webos-evidence.js webos-recs-store.js webos-recs.js webos-enhance-rank.js webos-enhance.js webos-retry.js webos-subs.js webos-subsync.js webos-embedsubs.js webos-doctor-core.js webos-doctor-switch.js webos-doctor.js webos-sources-cards.js webos-sources.js webos-settings.js webos-diag.js webos-details.js webos-home-trailer.js webos-home.js webos-search.js webos-layer.js webos-debug.js webos-logview.js
APP_ID := $(shell python3 -c "import json; print(json.load(open('app/appinfo.json'))['id'])" 2>/dev/null)
NEED_APP_ID := 1
ifeq ($(MAKECMDGOALS),clean)
NEED_APP_ID :=
endif
ifeq ($(MAKECMDGOALS),samsung-package)
NEED_APP_ID :=
endif
ifeq ($(MAKECMDGOALS),macapp-build)
NEED_APP_ID :=
endif
ifeq ($(NEED_APP_ID),1)
ifeq ($(strip $(APP_ID)),)
$(error app/appinfo.json is missing a non-empty id)
endif
endif
PATCH_DEPS := $(wildcard patches/*.patch)
# patches/*.patch is applied in alphabetical order; webos-resume-position.patch matches context inserted by audio-track-selection.patch
BRAND_DEPS := $(wildcard brand/*.png)
SERVER_STAMP = service/.server-$(SERVER_VERSION).stamp

MACAPP_SDK := $(HOME)/.local/share/target-sdks
MACAPP_CARGO_HOME := $(MACAPP_SDK)/cargo
MACAPP_RUSTUP_HOME := $(MACAPP_SDK)/rustup
MACAPP_TARGET := /private/tmp/macapp-target

.PHONY: build package deploy launch restart clean ffmpeg lint-css check-profiles samsung-package macapp-build ci ci-fast hooks lint syntax

$(SERVER_STAMP): Makefile tools/patch-webos-server.py
	@echo "==> Downloading Stremio server v$(SERVER_VERSION)..."
	@set -e; \
	echo "SERVER_DOWNLOAD_SHA256=$(SERVER_DOWNLOAD_SHA256)"; \
	if [ -z "$(SERVER_DOWNLOAD_SHA256)" ] && [ "$(ALLOW_UNVERIFIED)" != 1 ]; then \
		echo "ERROR: SERVER_DOWNLOAD_SHA256 is empty; set it or pass ALLOW_UNVERIFIED=1" >&2; exit 1; \
	fi; \
	tmpd=$$(mktemp -d); \
	trap 'rm -rf "$$tmpd"' EXIT; \
	curl -fsS --retry 3 --connect-timeout 15 --max-time 300 --proto '=https' -o "$$tmpd/raw.js" "https://dl.strem.io/server/v$(SERVER_VERSION)/webos/server.js"; \
	if [ -n "$(SERVER_DOWNLOAD_SHA256)" ]; then echo "$(SERVER_DOWNLOAD_SHA256)  $$tmpd/raw.js" | shasum -a 256 -c -; \
	else echo "WARNING: SERVER_DOWNLOAD_SHA256 empty, ALLOW_UNVERIFIED=1" >&2; fi; \
	cp "$$tmpd/raw.js" "$$tmpd/server.js"; \
	python3 tools/patch-webos-server.py "$$tmpd/server.js"; \
	chmod 0644 "$$tmpd/server.js"; \
	mv "$$tmpd/server.js" service/server.js; \
	touch $@

service/server.js: $(SERVER_STAMP)
	@if [ ! -s service/server.js ]; then rm -f "$(SERVER_STAMP)"; $(MAKE) "$(SERVER_STAMP)"; fi
	@test -s service/server.js

service/bin/.ffmpeg-built: tools/build-ffmpeg.sh
	@./tools/build-ffmpeg.sh
	@test -x service/bin/ffmpeg && test -x service/bin/ffprobe
	@touch $@

service/bin/ffmpeg service/bin/ffprobe: service/bin/.ffmpeg-built
	@test -x "$@" || { rm -f service/bin/.ffmpeg-built; $(MAKE) service/bin/.ffmpeg-built; test -x "$@"; }

ffmpeg: service/bin/ffmpeg service/bin/ffprobe

lint-css:
	@command -v stylelint >/dev/null 2>&1 || { echo "ERROR: install stylelint and stylelint-declaration-strict-value, then re-run make lint-css" >&2; exit 127; }
	@stylelint "service/*.css" --config stylelint.config.mjs

lint:
	@test -x node_modules/.bin/eslint || { echo "ERROR: run npm install so eslint is in node_modules/.bin" >&2; exit 127; }
	@test -x node_modules/.bin/stylelint || { echo "ERROR: run npm install so stylelint is in node_modules/.bin" >&2; exit 127; }
	@node_modules/.bin/eslint --no-config-lookup --config eslint.config.mjs .
	@node_modules/.bin/stylelint "service/*.css" --config stylelint.config.mjs

syntax:
	@tools/run-local-ci.sh syntax

ci-fast:
	@tools/run-local-ci.sh fast

ci:
	@tools/run-local-ci.sh full

hooks:
	@chmod +x .githooks/commit-msg .githooks/prepare-commit-msg .githooks/pre-commit .githooks/pre-push .githooks/pre-merge-commit tools/run-local-ci.sh
	@current=$$(git config --get core.hooksPath || true); \
	if [ -z "$$current" ]; then \
		git config core.hooksPath .githooks; \
		echo "core.hooksPath=.githooks"; \
	elif [ "$$current" != .githooks ]; then \
		echo "ERROR: core.hooksPath is $$current; leave it or set .githooks" >&2; \
		exit 1; \
	else \
		echo "core.hooksPath already .githooks"; \
	fi

check-profiles:
	@node tools/target-profiles/check_profiles.mjs --profile samsung-m63 app service samsung
	@node tools/target-profiles/check_profiles.mjs --profile lg-chrome68
	@node tools/target-profiles/check_profiles.mjs --profile lg-chrome120
	@if test -d service/www; then node tools/target-profiles/check_profiles.mjs --profile samsung-m63 service/www || echo "service/www: bundled upstream findings listed above" >&2; true; fi

service/www/.build-$(VIDAA_REF).stamp: $(SERVER_STAMP) $(PATCH_DEPS) patches service/www-rule.md $(BRAND_DEPS) service/index.html service/manifest.json tools/apply-palette.py tools/apply-brand.py tools/check-brand-build.cjs Makefile $(addprefix service/,$(TWEAKS))
	@echo "==> Downloading Vidaa frontend..."
	@set -e; \
	echo "VIDAA_SHA256=$(VIDAA_SHA256)"; \
	if [ -z "$(VIDAA_SHA256)" ] && [ "$(ALLOW_UNVERIFIED)" != 1 ]; then \
		echo "ERROR: VIDAA_SHA256 is empty; set it or pass ALLOW_UNVERIFIED=1" >&2; exit 1; \
	fi; \
	VERSION=$$(python3 -c "import json; print(json.load(open('app/appinfo.json'))['version'])"); \
	test -n "$$VERSION"; \
	tmpd=$$(mktemp -d); \
	trap 'rm -rf "$$tmpd"' EXIT; \
	curl -fsSL --retry 3 --connect-timeout 15 --max-time 300 --proto '=https' --proto-redir '=https' -o "$$tmpd/vidaa.tar.gz" "$(VIDAA_REPO)"; \
	if [ -n "$(VIDAA_SHA256)" ]; then echo "$(VIDAA_SHA256)  $$tmpd/vidaa.tar.gz" | shasum -a 256 -c -; \
	else echo "WARNING: VIDAA_SHA256 empty, ALLOW_UNVERIFIED=1" >&2; fi; \
	mkdir -p "$$tmpd/extract"; \
	tar xzf "$$tmpd/vidaa.tar.gz" --no-same-owner --strip-components=1 -C "$$tmpd/extract"; \
	echo "==> Building service/www/..."; \
	www=$$tmpd/www; \
	mkdir -p "$$www"; \
	cp service/www-rule.md "$$www/AGENTS.md"; \
	for pat in '*.js' '*.wasm' '*.ttf' '*.png' '*.svg'; do \
		found=0; \
		for f in $$tmpd/extract/$$pat; do \
			[ -e "$$f" ] || continue; \
			cp "$$f" "$$www/" || exit 1; \
			found=1; \
		done; \
		[ "$$found" = 1 ] || { echo "ERROR: Vidaa extract has no $$pat" >&2; exit 1; }; \
	done; \
	cp service/index.html "$$www/index.html"; \
	cp service/manifest.json brand/icon*.png "$$www/"; \
	for f in $(TWEAKS); do cp "service/$$f" "$$www/$$f" || exit 1; done; \
	vflag=; \
	if patch -v 2>&1 | grep -q Apple; then vflag="-V none"; fi; \
	for p in patches/*.patch; do \
		[ -e "$$p" ] || continue; \
		echo "    Applying $$(basename $$p)..."; \
		patch $$vflag --batch --forward --fuzz=0 -p0 -d "$$www" < "$$p" || { echo "FAILED $$p"; exit 1; }; \
	done; \
	if find "$$www" -name '*.rej' | grep -q .; then \
		echo "ERROR: patch left .rej files"; find "$$www" -name '*.rej'; exit 1; \
	fi; \
	find "$$www" -name '*.orig' -delete; \
	APP_ID="$(APP_ID)"; \
	for f in "$$www/main.js" "$$www/service.js"; do \
		if grep -q '__WEBOS_APP_ID__' "$$f" 2>/dev/null; then \
			sed -i '' "s/__WEBOS_APP_ID__/$$APP_ID/g" "$$f" 2>/dev/null || sed -i "s/__WEBOS_APP_ID__/$$APP_ID/g" "$$f"; \
		fi; \
	done; \
	if grep -rq '__WEBOS_APP_ID__' "$$www"; then echo "ERROR: app id placeholder left in www" >&2; exit 1; fi; \
	{ cat service/webos-compat.js; printf '\n'; cat "$$www/v5-worker.js"; } > "$$www/v5-worker.compat.js" || exit 1; \
	mv "$$www/v5-worker.compat.js" "$$www/v5-worker.js" || exit 1; \
	python3 tools/apply-palette.py "$$www"; \
	python3 tools/apply-brand.py "$$www"; \
	rm -rf service/.www.new; \
	mv "$$www" service/.www.new; \
	if [ -d service/www ]; then \
		rm -rf service/.www.old; \
		mv service/www service/.www.old; \
		mv service/.www.new service/www || { mv service/.www.old service/www; exit 1; }; \
		rm -rf service/.www.old; \
	else \
		mv service/.www.new service/www; \
	fi; \
	touch $@

build: service/www/.build-$(VIDAA_REF).stamp service/server.js
	@node tools/check-brand-build.cjs
	@node tools/check-compat-build.cjs
	@echo "==> Build complete"

# Only the files the TV runs go into the package: no dotfiles, patch backups or files of the upstream repo tooling
package: build ffmpeg
	@set -e; \
	VERSION=$$(python3 -c "import json; print(json.load(open('app/appinfo.json'))['version'])"); \
	test -n "$$VERSION"; \
	IPK="$(APP_ID)_$${VERSION}_all.ipk"; \
	rm -f "$$IPK"; \
	staged=$$(mktemp -d); \
	trap 'rm -rf "$$staged"' EXIT; \
	rsync -a --exclude '.*' --exclude '*.orig' --exclude 'playwright.config.js' --exclude 'server-settings.json' app service "$$staged"/; \
	test "$$(stat -f %OLp "$$staged/service/server.js" 2>/dev/null || stat -c %a "$$staged/service/server.js")" = 644; \
	ares-package --no-minify "$$staged"/app "$$staged"/service -o .; \
	test -f "$$IPK"

samsung-package:
	@echo "==> Packaging Samsung widget..."
	@set -e; \
	if [ -x "$(TIZEN)" ]; then \
		tizen="$(TIZEN)"; \
	elif command -v tizen >/dev/null 2>&1; then \
		tizen=$$(command -v tizen); \
	else \
		echo "ERROR: Tizen CLI not found at $(TIZEN) and not on PATH. Set TIZEN to the tizen binary." >&2; \
		exit 127; \
	fi; \
	root=$$(pwd); \
	stage="$$root/$(SAMSUNG_STAGE)"; \
	out="$$root/$(SAMSUNG_DIST)"; \
	rm -rf "$$stage"; \
	mkdir -p "$$stage" "$$out"; \
	rm -f "$$out"/*.wgt; \
	for f in $(SAMSUNG_WGT_FILES); do \
		test -f "samsung/$$f" || { echo "ERROR: missing samsung/$$f" >&2; exit 1; }; \
		cp "samsung/$$f" "$$stage/$$f"; \
	done; \
	if [ -n "$(TIZEN_PROFILE)" ]; then \
		"$$tizen" package -t wgt -s "$(TIZEN_PROFILE)" -o "$$out" -- "$$stage"; \
	else \
		"$$tizen" package -t wgt -o "$$out" -- "$$stage"; \
	fi; \
	wgt=$$(ls "$$out"/*.wgt 2>/dev/null | head -n 1); \
	test -n "$$wgt" || { echo "ERROR: tizen package produced no .wgt in $$out" >&2; exit 1; }; \
	echo "==> Samsung widget $$wgt"

macapp-build:
	@echo "==> Building BombaFlix macOS app (ad-hoc, no launch)..."
	@set -e; \
	test -x "$(MACAPP_CARGO_HOME)/bin/cargo-tauri" || { \
		echo "ERROR: cargo-tauri missing at $(MACAPP_CARGO_HOME)/bin/cargo-tauri" >&2; \
		exit 127; \
	}; \
	export CARGO_HOME="$(MACAPP_CARGO_HOME)" RUSTUP_HOME="$(MACAPP_RUSTUP_HOME)" \
		CARGO_TARGET_DIR="$(MACAPP_TARGET)" CI=1 \
		PATH="$(MACAPP_CARGO_HOME)/bin:$$PATH"; \
	cd macapp && cargo tauri build --debug --bundles app --ci; \
	test -d "$(MACAPP_TARGET)/debug/bundle/macos/BombaFlix.app"; \
	echo "==> BombaFlix.app $(MACAPP_TARGET)/debug/bundle/macos/BombaFlix.app"

deploy: package
	@set -e; \
	VERSION=$$(python3 -c "import json; print(json.load(open('app/appinfo.json'))['version'])"); \
	IPK="$(APP_ID)_$${VERSION}_all.ipk"; \
	ok=0; \
	for i in 1 2 3 4 5; do \
		if ares-install --device "$(DEVICE)" "$$IPK"; then ok=1; break; fi; \
		sleep 3; \
	done; \
	test "$$ok" = 1; \
	ares-launch --device "$(DEVICE)" "$(APP_ID)"

launch:
	@ares-launch --device "$(DEVICE)" "$(APP_ID)"

restart:
	@-ares-launch --device "$(DEVICE)" --close "$(APP_ID)"
	@sleep 1
	@ares-launch --device "$(DEVICE)" "$(APP_ID)"

clean:
	@set -e; \
	VERSION=$$(python3 -c "import json; print(json.load(open('app/appinfo.json'))['version'])" 2>/dev/null || true); \
	rm -rf service/www service/www.new service/.www.new service/.www.old service/server.js service/bin service/.server-*.stamp service/www/.build-*.stamp; \
	if [ -n "$$VERSION" ] && [ -n "$(APP_ID)" ]; then rm -f "$(APP_ID)_$${VERSION}_all.ipk"; fi
