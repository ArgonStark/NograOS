# NograOS brand

The mark is an N folded from one ribbon, with two circuit tails: one leaves the
diagonal at the top right, one leaves the left stem at the bottom left. It was
drawn from scratch as vector geometry in `tools/marklib.py`; no third-party
artwork is used. The wordmark is outlined from Outfit (SIL OFL, licence in
`tools/OFL-Outfit.txt`), so no font needs to be installed to show it.

## Colours

| Role | Value | Use |
|---|---|---|
| Nogra Blue | `#3B82F6` | interaction: links, buttons, focus |
| Nogra Indigo | `#6366F1` | AI capability: model, agent, tools (fills, borders, graphics) |
| Indigo text | `#818CF8` | indigo for **words** on dark surfaces; `#6366F1` alone is 4.3:1 on Midnight and 3.8:1 on the surface, below AA |
| Nogra Midnight | `#080C20` | dark background |
| Surface / border | `#151B35` / `#303B60` | panels and hairlines |
| Text / muted | `#F1F5F9` / `#94A3B8` | |
| Success / needs approval / denied | `#22C55E` / `#F59E0B` / `#EF4444` | always next to text or an icon |

`palette.json` is the source, `palette.css` the same values as custom
properties, and `light` in the JSON has darker values for white backgrounds.

## Files

| Path | What |
|---|---|
| `logo/nogra-mark.svg` | full-colour mark |
| `logo/nogra-mark-mono.svg`, `-mono-white.svg` | one-colour mark (creases cut out, no second colour) |
| `logo/nogra-logo-{stacked,horizontal}-{dark,light}.svg` | mark with the NograOS wordmark |
| `icons/hicolor/{16x16,32x32,128x128}/apps/nogra-os.png` | app icon, drawn separately for each size |
| `icons/hicolor/scalable/apps/nogra-os.svg` | app icon, vector |
| `icons/hicolor/symbolic/apps/nogra-os-symbolic.svg` | symbolic icon, recoloured by GTK |
| `wallpapers/nogra-{light,dark}.png` | 3840×2160 desktop wallpapers (SVG sources beside them) |
| `gnome/nogra-wallpapers.xml` | entry for GNOME Settings → Background |
| `dconf/00-nogra-branding` | system defaults for wallpaper and accent colour |
| `install-branding.sh` | installs all of the above into a staging tree |

## Icon names for the image

- App and distributor icon: `nogra-os`
- Symbolic: `nogra-os-symbolic`
- `os-release`: `LOGO=nogra-os`
- Plain logo file: `/usr/share/pixmaps/nogra-os-logo.svg`
- Wallpapers: `/usr/share/backgrounds/nogra/nogra-light.png` and `nogra-dark.png`

## Install

```sh
os/branding/install-branding.sh --root "$STAGING"      # add --dark-default to prefer the dark style
# then, inside the image (a chroot hook is enough):
gtk-update-icon-cache -q -f -t /usr/share/icons/hicolor && dconf update
```

The script only writes system locations: icons, wallpapers, the GNOME wallpaper
list, and a system dconf database named `nogra` (it adds `system-db:nogra` to
`/etc/dconf/profile/user` after the existing lines). It never touches a home
directory or `/etc/skel`, and locks no key, so a wallpaper or accent colour a
user chose stays: user settings always override system defaults. It is safe to
run twice, and `--uninstall` removes exactly the files it installed. `--dry-run`
prints what it would do.

## Mission Control

`apps/mission-control` carries the same mark and palette: the product home, the interactive
desktop demo and the operational views (Mission Control, Market, Wallet, Agent identity). It
starts dark; the user's explicit choice (the Theme button or `?theme=light`) wins. Its logo and
favicon ship from `apps/mission-control/public/`; `os/live/stage-web-dist.py` accepts
`brand/*.svg`, `favicon.svg` and `favicon-32.png` only when they are byte-identical to that
folder, like the fonts, and `os/live/test-stage-web-dist.py` covers it.

## Preview

`apps/mission-control/docs/brand/` holds captures of the current browser build at 1366x768 and
1920x1080: the product home, the interactive desktop demo with its Applications launcher,
Mission Control, Market and Wallet in the dark theme, and Mission Control and Market in the
light one. They are captures of the web build, **not** of a booted GNOME session, and no
wallpaper or icon is composed into them. A direct capture of the GNOME desktop with the
wallpaper, icons and launcher comes from a real device. To rebuild the web captures:

```sh
cd apps/mission-control && npm run build && node scripts/capture-ui.mjs docs/brand
```

## Checks

```sh
os/branding/test/install.test.sh   # staging install, idempotence, user data untouched, uninstall
python3 os/branding/test/contrast.py   # WCAG contrast of the palette, legibility of the 16/32/128 icons
```

## Regenerating

`tools/build.sh` rebuilds every generated file from `tools/marklib.py` (needs
python3, fontTools for the wordmark, node with playwright, ImageMagick). The
generated files are committed, so this is only needed after a change to the mark.
