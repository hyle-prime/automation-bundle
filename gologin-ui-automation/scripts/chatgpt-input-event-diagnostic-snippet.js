(() => {
  "use strict";

  const CONTROL_SOURCE = "GLA_INPUT_AUTOMATION_DIAG_CONTROL_V2";
  const STATUS_SOURCE = "GLA_INPUT_AUTOMATION_DIAG_STATUS_V2";

  function handleStatus(event) {
    if (event.source !== window || event.origin !== location.origin) return;
    if (event.data?.source !== STATUS_SOURCE) return;
    console.log(
      `GLA_INPUT_AUTOMATION_DIAG_V2:CONTROL_ACK:${event.data.status}`
    );
    window.removeEventListener("message", handleStatus, true);
  }

  window.addEventListener("message", handleStatus, true);
  window.postMessage(
    { source: CONTROL_SOURCE, action: "export" },
    location.origin
  );

  setTimeout(() => {
    window.removeEventListener("message", handleStatus, true);
  }, 5000);

  console.log(
    "GLA_INPUT_AUTOMATION_DIAG_V2:EXPORT_REQUESTED"
  );
})();
