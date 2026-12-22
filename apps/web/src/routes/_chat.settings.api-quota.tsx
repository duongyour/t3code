import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { ApiQuotaSettingsPanel } from "../components/settings/ApiQuotaSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function SettingsApiQuotaRoute() {
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to manage API quotas.`
          : gt`Connect an environment to manage API quotas.`}
      </p>
    );
  }
  return <ApiQuotaSettingsPanel environmentId={environment.environmentId} />;
}

export const Route = createFileRoute("/_chat/settings/api-quota")({
  component: SettingsApiQuotaRoute,
});
