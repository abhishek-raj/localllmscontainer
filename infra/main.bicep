targetScope = 'resourceGroup'

param environmentName string
@description('Must match the existing environment region.')
param location string
param registryName string
param identityName string = 'qwen-gateway-pull'
param environmentStorageName string = 'qwen-models'
param gatewayName string = 'qwen-gateway'

@description('Existing workload profile NAME for Consumption-GPU-NC24-A100, not a dedicated NC24-A100 profile. Empty skips A100 models in models.json.')
param gpuWorkloadProfileName string = ''

@description('Existing workload profile NAME for Consumption-GPU-NC8as-T4. Empty skips T4 models in models.json.')
param t4WorkloadProfileName string = ''

@description('Existing ordinary CPU Consumption profile name.')
param cpuWorkloadProfileName string = 'Consumption'

@description('Gateway image built in the bootstrap registry; prefer an immutable digest.')
param gatewayImage string

@description('Official llama.cpp server-cuda image pinned by digest, e.g. ghcr.io/ggml-org/llama.cpp@sha256:...')
param modelImage string

@description('Use each model\'s MTP head for speculative decoding. Flip without a workflow run: az containerapp update --set-env-vars MTP_ENABLED=false (restarts that model container).')
param mtpEnabled bool = true

@description('Maximum thinking tokens per response before llama.cpp forces the answer; -1 means unlimited. Flip without a workflow run: az containerapp update --set-env-vars LLAMA_ARG_THINK_BUDGET=<n> (restarts the model container).')
@minValue(-1)
param thinkingBudgetTokens int = 8192

@description('Largest max_tokens the gateway accepts and its default when a request sets none. Must be below the model context.')
@minValue(1)
@maxValue(32768)
param maxOutputTokens int = 32768

@description('Overrides every A100 model\'s layers kept in VRAM: "all", "auto", or an exact count. Lower counts spill layers to CPU, which approximates a smaller GPU for capacity testing. Empty uses models.json. T4 models always use their catalog value, because llama.cpp must fit them automatically.')
param gpuLayers string = ''

@description('Optional CIDR allowlist for the public gateway, for example ["203.0.113.4/32"]. Empty means any address may reach the gateway and only the API key stands between the internet and the GPU.')
param allowedClientIpRanges array = []

@description('Optional unique suffix to create fresh revisions of both apps, including after secret rotation.')
@maxLength(50)
param deploymentRevision string = ''

@secure()
@minLength(32)
param gatewayApiKey string

@secure()
@minLength(32)
param backendApiKey string

resource environment 'Microsoft.App/managedEnvironments@2025-01-01' existing = {
  name: environmentName
}
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}
resource pullIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: identityName
}

// A GPU container must request its whole workload profile. The startup probe allows 60 checks, so
// the period sets the load window: 20 minutes covers Qwen4's ~35 GB read from Azure Files on either GPU.
var gpuSizes = {
  a100: { profile: gpuWorkloadProfileName, cpu: 24, memory: '220Gi', startupPeriodSeconds: 20 }
  t4: { profile: t4WorkloadProfileName, cpu: 8, memory: '56Gi', startupPeriodSeconds: 20 }
}
// A model is deployed only when the workload profile for its GPU is configured.
var models = filter(loadJsonContent('../models.json').models, m => !empty(gpuSizes[m.gpu].profile))

// llama.cpp loads any configured draft model, so the speculative settings must be set or unset together.
// This wrapper derives them from the single MTP_ENABLED flag when the container starts. A model whose
// MTP head is built into its weights has no MTP_MODEL_PATH.
// Windows checkouts give this string CRLF line endings; the command strips CR because /bin/sh rejects it.
var modelEntrypoint = '''
set -eu
case "$(printf '%s' "${MTP_ENABLED:-}" | tr 'A-Z' 'a-z')" in
  true)
    export LLAMA_ARG_SPEC_TYPE=draft-mtp
    if [ -n "${MTP_MODEL_PATH:-}" ]; then
      export LLAMA_ARG_SPEC_DRAFT_MODEL="$MTP_MODEL_PATH"
    else
      unset LLAMA_ARG_SPEC_DRAFT_MODEL
    fi
    if [ -n "${MTP_DRAFT_TOKENS:-}" ]; then
      export LLAMA_ARG_SPEC_DRAFT_N_MAX="$MTP_DRAFT_TOKENS"
    fi
    echo "MTP speculative decoding: enabled (${MTP_MODEL_PATH:-built into the model})"
    ;;
  false)
    unset LLAMA_ARG_SPEC_TYPE LLAMA_ARG_SPEC_DRAFT_MODEL LLAMA_ARG_SPEC_DRAFT_N_MAX
    echo "MTP speculative decoding: disabled"
    ;;
  *)
    echo "MTP_ENABLED must be true or false" >&2
    exit 64
    ;;
esac
exec /app/llama-server
'''

resource modelApps 'Microsoft.App/containerApps@2025-01-01' = [for m in models: {
  name: m.appName
  location: location
  properties: {
    managedEnvironmentId: environment.id
    workloadProfileName: gpuSizes[m.gpu].profile
    configuration: {
      activeRevisionsMode: 'Single'
      secrets: [{ name: 'backend-api-key', value: backendApiKey }]
      ingress: {
        external: false
        targetPort: 8080
        transport: 'http'
        allowInsecure: false
      }
    }
    template: {
      revisionSuffix: empty(deploymentRevision) ? null : deploymentRevision
      containers: [{
        name: 'model'
        image: modelImage
        command: ['/bin/sh', '-c', replace(modelEntrypoint, '\r', '')]
        resources: { cpu: gpuSizes[m.gpu].cpu, memory: gpuSizes[m.gpu].memory }
        env: concat([
          // Later split shards are found next to the first file by name.
          { name: 'LLAMA_ARG_MODEL', value: '/models/${m.files[0].fileName}' }
          { name: 'MTP_ENABLED', value: mtpEnabled ? 'true' : 'false' }
          { name: 'MTP_MODEL_PATH', value: contains(m.mtp, 'fileName') ? '/models/${m.mtp.fileName}' : '' }
          { name: 'LLAMA_ARG_ALIAS', value: m.alias }
          { name: 'LLAMA_ARG_HOST', value: '0.0.0.0' }
          { name: 'LLAMA_ARG_PORT', value: '8080' }
          { name: 'LLAMA_ARG_N_GPU_LAYERS', value: m.gpu == 'a100' && !empty(gpuLayers) ? gpuLayers : m.gpuLayers }
          { name: 'LLAMA_ARG_CTX_SIZE', value: string(m.contextTokens) }
          { name: 'LLAMA_ARG_N_PARALLEL', value: '3' }
          { name: 'LLAMA_ARG_KV_UNIFIED', value: 'true' }
          { name: 'LLAMA_ARG_THINK_BUDGET', value: string(thinkingBudgetTokens) }
          { name: 'LLAMA_ARG_THINK_BUDGET_MESSAGE', value: '\n\nI have reached my thinking budget. I will summarize what I established, then take one concrete step, choosing a different one if my last action failed.\n' }
          { name: 'LLAMA_ARG_JINJA', value: 'true' }
          { name: 'LLAMA_API_KEY', secretRef: 'backend-api-key' }
        ], contains(m.mtp, 'draftTokens') ? [{ name: 'MTP_DRAFT_TOKENS', value: string(m.mtp.draftTokens) }] : [])
        volumeMounts: [{ volumeName: 'models', mountPath: '/models' }]
        probes: [
          {
            type: 'Startup'
            httpGet: { path: '/health', port: 8080 }
            periodSeconds: gpuSizes[m.gpu].startupPeriodSeconds
            timeoutSeconds: 5
            failureThreshold: 60
          }
          {
            type: 'Readiness'
            httpGet: { path: '/health', port: 8080 }
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 3
          }
        ]
      }]
      volumes: [{
        name: 'models'
        storageType: 'AzureFile'
        storageName: environmentStorageName
      }]
      scale: {
        minReplicas: 0
        maxReplicas: 1
        cooldownPeriod: 600
        rules: [{
          name: 'inference-http'
          http: { metadata: { concurrentRequests: '3' } }
        }]
      }
    }
  }
}]

resource gateway 'Microsoft.App/containerApps@2025-01-01' = {
  name: gatewayName
  location: location
  dependsOn: [modelApps]
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${pullIdentity.id}': {} }
  }
  properties: {
    managedEnvironmentId: environment.id
    workloadProfileName: cpuWorkloadProfileName
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [{
        server: registry.properties.loginServer
        identity: pullIdentity.id
      }]
      secrets: [
        { name: 'gateway-api-key', value: gatewayApiKey }
        { name: 'backend-api-key', value: backendApiKey }
      ]
      ingress: {
        external: true
        targetPort: 8080
        transport: 'http'
        allowInsecure: false
        // Any Allow rule makes every other address denied at the edge, before the GPU can wake.
        ipSecurityRestrictions: [for (range, index) in allowedClientIpRanges: {
          name: 'allowed-${index}'
          description: 'Operator allowlist'
          ipAddressRange: range
          action: 'Allow'
        }]
      }
    }
    template: {
      revisionSuffix: empty(deploymentRevision) ? null : deploymentRevision
      containers: [{
        name: 'gateway'
        image: gatewayImage
        resources: { cpu: json('0.25'), memory: '0.5Gi' }
        env: [
          { name: 'PORT', value: '8080' }
          // Internal ingress FQDNs are <app>.internal.<environment domain>; the workflow verifies them
          // after deployment, because Bicep cannot loop over the deployed apps' properties here.
          { name: 'MODEL_BACKENDS', value: join(map(models, m => '${m.alias}=https://${m.appName}.internal.${environment.properties.defaultDomain}'), ',') }
          { name: 'GATEWAY_API_KEY', secretRef: 'gateway-api-key' }
          { name: 'BACKEND_API_KEY', secretRef: 'backend-api-key' }
          { name: 'MAX_BODY_BYTES', value: '1048576' }
          { name: 'MAX_CONCURRENT_REQUESTS', value: '3' }
          { name: 'REQUESTS_PER_MINUTE', value: '30' }
          { name: 'MAX_OUTPUT_TOKENS', value: string(maxOutputTokens) }
          { name: 'UPSTREAM_TIMEOUT_MS', value: '1800000' }
          { name: 'UPSTREAM_IDLE_TIMEOUT_MS', value: '210000' }
        ]
        probes: [
          {
            type: 'Startup'
            httpGet: { path: '/healthz', port: 8080 }
            periodSeconds: 2
            failureThreshold: 30
          }
          {
            type: 'Readiness'
            httpGet: { path: '/readyz', port: 8080 }
            periodSeconds: 10
          }
          {
            type: 'Liveness'
            httpGet: { path: '/healthz', port: 8080 }
            periodSeconds: 30
          }
        ]
      }]
      scale: {
        minReplicas: 0
        maxReplicas: 1
        rules: [{
          name: 'gateway-http'
          http: { metadata: { concurrentRequests: '10' } }
        }]
      }
    }
  }
}

output gatewayBaseUrl string = 'https://${gateway.properties.configuration.ingress.fqdn}/v1'
output models array = [for m in models: { alias: m.alias, appName: m.appName, gpu: m.gpu }]
