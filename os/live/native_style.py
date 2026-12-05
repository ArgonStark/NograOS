"""Style NograOS windows without modifying the owner's desktop settings."""
from pathlib import Path


_provider = None


def styled(widget, *classes):
    context = widget.get_style_context()
    for name in classes:
        context.add_class(name)
    return widget


def caption(Gtk, text):
    return styled(Gtk.Label(label=text, xalign=0, wrap=True), "nogra-caption")


def style_window(window, Gtk, *, subtitle=None):
    global _provider
    if _provider is None:
        _provider = Gtk.CssProvider()
        _provider.load_from_path(str(Path(__file__).with_name("native-ui.css")))
        Gtk.StyleContext.add_provider_for_screen(window.get_screen(), _provider,
                                                 Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
    styled(window, "nogra-native")
    if window.get_titlebar() is None:
        chrome = Gtk.HeaderBar(title=window.get_title(), show_close_button=True)
        if subtitle:
            chrome.set_subtitle(subtitle)
        chrome.pack_start(brand_mark(Gtk, 18))
        chrome.get_accessible().set_name("Window title bar")
        window.set_titlebar(chrome)


def brand_mark(Gtk, size):
    from gi.repository import GdkPixbuf

    installed = Path("/usr/share/nogra/mission-control/brand/nogra-mark.svg")
    source = Path(__file__).with_name("branding") / "nogra-os.svg"
    for candidate in (installed, source):
        if candidate.is_file():
            return Gtk.Image.new_from_pixbuf(GdkPixbuf.Pixbuf.new_from_file_at_scale(str(candidate), size, size, True))
    return Gtk.Image.new_from_icon_name("applications-system-symbolic", Gtk.IconSize.BUTTON)


def status(widget, text, tone):
    context = widget.get_style_context()
    for name in ("positive", "warning", "activity", "neutral"):
        context.remove_class("nogra-" + name)
    context.add_class("nogra-" + tone)
    widget.set_text(text)
