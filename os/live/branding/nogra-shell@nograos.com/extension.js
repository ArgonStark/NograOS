import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

const launchers = [
    ['Mission Control', 'nogra-mission-view.desktop'],
    ['Agent Terminal', 'nogra-agent-terminal.desktop'],
    ['Wallet', 'org.nograos.Wallet.desktop'],
    ['Marketplace', 'nogra-market.desktop'],
];

export default class NograDesktop extends Extension {
    enable() {
        const button = new PanelMenu.Button(0.0, 'NograOS applications');
        this._indicator = button;
        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        box.add_child(new St.Icon({icon_name: 'nogra-os', style_class: 'nogra-panel-brand-icon'}));
        box.add_child(new St.Label({text: 'NograOS', y_align: Clutter.ActorAlign.CENTER}));
        button.add_child(box);

        const apps = Shell.AppSystem.get_default();
        const items = launchers.map(([label, desktopId]) => {
            const item = button.menu.addAction(label, () => {
                const app = apps.lookup_app(desktopId);
                if (app) {
                    app.activate();
                    Main.overview.hide();
                }
            });
            return [item, desktopId];
        });
        button.menu.connect('open-state-changed', (_menu, open) => {
            if (open) {
                for (const [item, desktopId] of items)
                    item.setSensitive(Boolean(apps.lookup_app(desktopId)));
            }
        });
        Main.panel.addToStatusArea(this.uuid, button, 1, 'left');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
