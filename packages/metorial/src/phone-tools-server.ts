import {PHONE_TOOLS, PHONE_TOOLS_PROVIDER} from '@sofa/contract';
import {createListingServer} from './listing-server.ts';

// biome-ignore lint/style/noDefaultExport: Metorial runs the default export of a function
export default createListingServer(PHONE_TOOLS_PROVIDER, Object.values(PHONE_TOOLS));
