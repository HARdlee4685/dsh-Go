// The agent part of the phone's bridge alone, as a Cordis plugin of a real `dsh`.
import { mountAgentHost } from '../../bridge/dsh-go-bridge/lib/agents/remote.js';

export const name = 'phone-hive', inject = ['agents', 'sessionController'];
export const apply = ctx => { mountAgentHost(ctx, { phoneMcp: false }); };
