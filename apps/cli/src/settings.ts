import {
  formatSettingsYaml,
  parseSettingsYaml,
  renderSettingsTemplate,
  type UserSettings,
} from '@sofa/contract';
import {fetchSettings, replaceSettings} from './api.ts';
import {CliError, formatDetails} from './cli-error.ts';
import {editText} from './editor.ts';
import {readTextFile, type Terminal} from './terminal.ts';
import {requireInteractive} from './text-source.ts';

/** The name of the file that the editor opens, whose extension makes it highlight YAML. */
const SETTINGS_FILE_NAME = 'settings.yaml';

/**
 * Replaces the user's settings by those in the YAML file `file`, or `-` for the standard input, or else by
 * what they write in an editor. Returns what to print.
 *
 * @throws {CliError} If the settings are invalid or cannot be changed.
 */
export async function editSettings(
  apiUrl: string,
  file: string | undefined,
  terminal: Terminal,
): Promise<string> {
  const save = async (yaml: string) => {
    await replaceSettings(apiUrl, validSettings(yaml));
    return 'Updated your settings. Workspaces get them when they next start, such as with sofa restart';
  };
  if (file !== undefined) {
    return save(await readTextFile(file, terminal));
  }

  requireInteractive(terminal, 'Pass the settings as YAML with --file <path>');
  const {settings} = await fetchSettings(apiUrl);
  const hasSettings = Object.keys(settings).length > 0;
  const original = hasSettings ? formatSettingsYaml(settings) : renderSettingsTemplate();
  return (await editText(SETTINGS_FILE_NAME, original, save, terminal)) ?? 'No changes made.';
}

function validSettings(yaml: string): UserSettings {
  const result = parseSettingsYaml(yaml);
  if (!result.ok) {
    throw new CliError(['Invalid settings:', ...formatDetails(result.errors)].join('\n'));
  }
  return result.settings;
}
