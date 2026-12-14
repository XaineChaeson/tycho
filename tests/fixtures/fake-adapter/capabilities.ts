// A deliberately incomplete driver even though every role flag is true.
import type { AdapterCapabilities } from '../../../shared/adapter-capabilities.ts';
export const capabilities: AdapterCapabilities = {
  roles:{worker:true,review:true,lead:true,sideAsk:true},
  leadAccess:{readonlyEnforcement:'none',controllerSupported:false},
  isolation:{supported:false,reason:'test',requirements:[]},
  mcp:{leadVerifyTools:false},
  resume:{supported:false,withTierChange:false},
  tier:{},usage:{cumulativeOnResume:false},identity:{groupingPolicy:'account'},
  display:{displayName:'test',loginHint:'',allowsAmbientRouterFallback:false,fallbackOrder:0},
};
