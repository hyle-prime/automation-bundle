// Public extension adapter. Call from the service worker only.
import {DocumentBridgeClient} from './pdf-bridge-client.js';
let client;
function bridge(){return client ||= new DocumentBridgeClient();}
export const DocumentPdfBridge=Object.freeze({
  requestPdfs(input,options={}){return bridge().requestPdfs(input,options.request_id);},
  // Compatibility: accepts an old single-file response, or returns transcript
  // only AFTER the entire new pair passes validation.
  requestPdf(input,options={}){return bridge().requestPdf(input,options.request_id);}
});
export default DocumentPdfBridge;
