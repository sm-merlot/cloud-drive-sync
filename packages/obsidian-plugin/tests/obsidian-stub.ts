// Just enough of the obsidian module for src/main.ts to load and for the
// vault-backed file system to work in tests.
export class TAbstractFile { path = ""; }
export class TFile extends TAbstractFile { stat = { mtime: 0, size: 0, ctime: 0 }; }
export class TFolder extends TAbstractFile { children: TAbstractFile[] = []; }
export class Component {}
export class Plugin extends Component {}
export class PluginSettingTab {}
export class Modal {}
export class Notice {}
export class Setting {}
export class Menu {}
export class ItemView extends Component {}
export class FileView extends ItemView {}
export const MarkdownRenderer = {};
export const Platform = { isMobile: false, isPhone: false, isDesktop: true };
export const setIcon = () => {};
export const requestUrl = async () => { throw new Error("no network in tests"); };
