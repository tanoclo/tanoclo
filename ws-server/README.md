# TaNoClo WebSocket & REST API Server

The **TaNoClo WebSocket & REST API Server** is the central backend engine for the TaNoClo project. Written in Node.js, it acts as the translation layer between the custom, binary WebSocket protocol used by the Internet Bridge and standard HTTP/JSON REST APIs used by mobile and web clients.

---

## 1. System Architecture & Routing Flow

The server manages a master-child process IPC architecture:
1.  **uWebSockets.js Binary Port (`988`):** The master process accepts TLS-encrypted WebSocket connections from patched Internet Bridges, decrypts the bridge frames, and routes the encapsulated CoAP packets.
2.  **Express REST Engine Child Process (`3111`):** Automatically spawned as a child process. It exposes the API, handles HTTP command APIs (port `3111`), and serves the web management SPA. The master and child communicate via local IPC channels.

```mermaid
graph TD
    subgraph Clients ["Clients"]
        IB["Patched Internet Bridge"]
        APK["Android/iOS App"]
        Web["Web Frontend Manager"]
    end

    subgraph ReverseProxy ["NGINX Reverse Proxy"]
        Proxy["NGINX SSL & Routing"]
    end

    subgraph Backend ["TaNoClo Backend Server (Master Process)"]
        WS_Listen["uWebSockets.js Listener (Port 988)"]
        WS_Parser["ws-bridge.js Frame Parser"]
        CoAP_Parse["coap.js Message Parser"]
        Msg_Router["message-router.js Dispatcher"]
        Worker_Pool["worker-pool.js (Packet Worker)"]
    end

    subgraph API_Process ["REST API Server (Forked Child Process)"]
        Express["Express REST Engine (Port 3111)"]
        Handlers["lib/handlers.js & routes/"]
        State_Snapshot["state-snapshot.js Seeding/Proxy"]
        SSE["sse.js Event Streaming"]
    end

    subgraph Storage ["Data Store"]
        DB["lib/db.js Driver"]
        MariaDB[("MariaDB Database")]
    end

    %% Network flows
    IB <-->|Binary WS Port 988| Proxy
    Mobile <-->|HTTPS REST| Proxy
    Web <-->|HTTPS REST| Proxy
    
    Proxy <-->|Local TLS Proxy| WS_Listen
    Proxy <-->|Local API Proxy| Express
    
    WS_Listen <--> WS_Parser
    WS_Parser <--> CoAP_Parse
    CoAP_Parse <--> Msg_Router
    Msg_Router <--> Worker_Pool
    
    %% IPC Channel
    Worker_Pool <-->|IPC Channel| Express
    
    Express <--> Handlers
    Handlers <--> State_Snapshot
    Handlers <--> SSE
    
    Handlers <--> DB
    Express <--> DB
    DB <--> MariaDB
```

---

## 2. Configuration & Environment Variables

All settings are managed via environment variables and loaded through [lib/config.js](lib/config.js).

### 2.1 Database Credentials
*   **`DB_HOST`** (String): Hostname or IP address of the MariaDB server. Default: `'127.0.0.1'`.
*   **`DB_PORT`** (Integer): Port of the MariaDB server. Default: `3306`.
*   **`DB_NAME`** (String): Database schema name. Default: `'tanoclo'`.
*   **`DB_USER`** (String): Database user account. Default: `'tanoclo'`.
*   **`DB_PASS`** (String): Database password. Default: `''`.

### 2.2 Server Port Configuration
*   **`WS_PORT`** (Integer): The listening port for the binary WebSocket server. Default: `988`.
*   **`HTTP_API_PORT`** or **`API_PORT`** (Integer): The listening port for the REST API and setup portal. Default: `3111`. `API_PORT` takes precedence if both are set.
*   **`HTTP_API_HOST`** or **`API_HOST`** (String, optional): Bind address for the REST API and setup portal.
    `API_HOST` takes precedence if both are set.
    When unset, the server listens on `::` with IPv4-mapped connections enabled,
    serving both IPv6 and IPv4 on systems that support dual-stack sockets. If IPv6
    is unavailable, it falls back to `0.0.0.0`. Set `API_HOST=0.0.0.0` for IPv4-only
    access, `127.0.0.1` for IPv4 loopback, or `::1` for IPv6 loopback. An explicit
    address is used as-is, without automatic fallback. This setting does not change
    the bridge WebSocket listener or firewall rules.

### 2.3 Cryptography & SSL Certificates
*   **`SSL_KEY_PATH`** (String): Path to the SSL private key for local TLS termination. Default: `'certs/tanoclo_key.pem'`.
*   **`SSL_CERT_PATH`** (String): Path to the SSL certificate for local TLS termination. Default: `'certs/tanoclo_cert.pem'`.
*   **`TADO_ROOT_CA_PATH`** (String): Path to the cloned/intercepted Root CA certificate. Default: `'certs/tadoRootCA.cer'`.
*   **`JWT_SECRET`** (String): Secret used to sign user JWT authorization tokens. If none given this will be generated automatically when the server starts for the first time.

### 2.4 System Settings
*   **`TANOCLO_DOMAIN`** (String): Base domain routing endpoint for host checks. Default: `'tanoclo.domain.com'`.
*   **`LOG_LEVEL`** (String): Console log level (`debug`, `info`, `warn`, `error`). Default: `'debug'`.
*   **`TANOCLO_ZONE_CONFIG_READONLY`** (Boolean): If `true`, blocks pushes of zone configurations to prevent accidental writes. Default: `true`. Can be changed on a per home basis from the Setup dashboard.
*   **`TANOCLO_SWAGGER_ENABLED`** (Boolean): Enables Swagger OpenAPI interactive documentation when `true`. Default: `true`. Can be changed from the Setup dashboard.
*   **`OTA_AUTO_UPDATE`** (Boolean): If `true`, auto-updates frontend bundles from GitHub OTA branch. Default: `true`. Can be changed from the Setup dashboard.
*   **`CARTO_API_KEY`** (String): API key for CARTO Basemaps raster tiles service. Removes watermark on geofence maps. Default: `''`. Can be changed from the Setup dashboard.

### 2.5 MQTT Configuration (Fallback Defaults)
Fallback environment variables loaded on initial setup before database values are configured:
*   **`MQTT_HOST`** (String): Hostname or IP address of the MQTT broker. Default: `''`.
*   **`MQTT_PORT`** (Integer): MQTT broker port. Default: `1883`.
*   **`MQTT_USERNAME`** (String): MQTT broker username. Default: `''`.
*   **`MQTT_PASSWORD`** (String): MQTT broker password. Default: `''`.
*   **`MQTT_ENABLED`** (Boolean): Enables Home Assistant MQTT auto-discovery when `true`. Default: `false`. Can be changed from the Setup dashboard.
*   **`MQTT_HA_PATH`** (String): Home Assistant discovery topic prefix. Default: `'homeassistant'`.

---

## 3. Directory & Module Inventory

### 3.1 Shared Modules (`ws-server/lib/`)
The core routing and protocol layers are modularized into JavaScript files inside the [`lib/`](lib/) folder:

*   **[`battery.js`](lib/battery.js):** Computes estimated battery drain curves and lifetimes for Smart Radiator Thermostats.
*   **[`coap-dedup.js`](lib/coap-dedup.js):** Inbound CoAP Confirmable (CON) message deduplication cache (RFC 7252 §4.5).
*   **[`coap-transport.js`](lib/coap-transport.js):** Low-level wrapper transmitting CoAP messages.
*   **[`coap.js`](lib/coap.js):** Custom parser and builder for RFC 7252 CoAP packets.
*   **[`command-api.js`](lib/command-api.js):** REST API endpoints to queue and push binary CoAP downlink commands to sleeping hardware.
*   **[`command-log.js`](lib/command-log.js):** Utility to write historical commands to filesystem logs.
*   **[`commands/`](lib/commands/):** Handlers compiling specific commands down to TLV packets.
    *   `device.js`: Encodes hardware parameters (display, orientation, limit calibration).
    *   `schedule.js`: Encodes smart schedules into compact time blocks.
    *   `zone.js`: Encodes zone temperature targets and overlays.
*   **[`config-capture.js`](lib/config-capture.js):** Append-only logging driver that streams Bridge-submitted settings to a JSONL logging catalog.
*   **[`config.js`](lib/config.js):** Loads, validates, and standardizes all system environment variables.
*   **[`cron.js`](lib/cron.js):** Central background cron scheduler for time broadcasts, early start heating updates, and weather calculations.
*   **[`db.js`](lib/db.js):** Primary database coordinator interface.
*   **[`db-* Entity Drivers`](lib/):** Entity-specific database query modules.
    *   `db-auth.js`: Verifies user login and TOTP credentials.
    *   `db-base.js`: Establishes the base MariaDB pool wrapper.
    *   `db-devices.js`: Device configurations, battery states, and connection tracking.
    *   `db-homes.js`: Home locations, geofence structures, and metadata.
    *   `db-migrate.js`: Migrates database schemas on startup.
    *   `db-snapshots.js`: State capture import, export, and snapshots.
    *   `db-utils.js`: Shared database query formatting helpers.
    *   `db-zones/`: Subdivided zone query modules (`state.js`, `overlays.js`, `schedule.js`, `etags.js`).
*   **[`device-manager.js`](lib/device-manager.js):** Coordinates active device states and checks.
*   **[`energy.js`](lib/energy.js):** Accumulates heating demand percentages over time to calculate estimated gas/energy consumption.
*   **[`geo-utils.js`](lib/geo-utils.js):** Implements Haversine distance formulas to support geolocation geofencing thresholds.
*   **[`ha-discovery/`](lib/ha-discovery/):** Auto-discovery builders registering Tado entities with Home Assistant over MQTT.
    *   `boiler-builders.js`: Generates OpenTherm telemetry sensors.
    *   `circuit-builders.js`: Generates heating circuit controls.
    *   `device-builders.js`: Generates physical TRV/Thermostat entities.
    *   `emulated-builders.js`: Generates emulated virtual device sensors and controls.
    *   `home-builders.js`: Generates Home presence tracking.
    *   `mobile-builders.js`: Generates mobile geofencing entities.
    *   `zone-builders.js`: Generates zone climate cards.
*   **[`handlers.js`](lib/handlers.js):** Route handler library matching incoming CoAP endpoints to database queries.
*   **[`handlers/`](lib/handlers/):** Sub-handlers parsing specific uplink CoAP packets.
    *   `coap-helpers.js`: Shared parsing utilities.
    *   `device-handlers.js`: Resolves device authorization, hardware parameters, and status checks.
    *   `telemetry-handlers.js`: Extracts temperature, humidity, and valve travel reports.
    *   `zone-handlers.js`: Extracts target schedules and active mode reports.
    *   `path-classifier.js`: Maps packet paths.
*   **[`logger.js`](lib/logger.js):** Console and file logging driver supporting rotation schemas.
*   **[`mappers.js`](lib/mappers.js):** Data mappers translating raw DB structures to API JSON.
*   **[`memory-dumper.js`](lib/memory-dumper.js):** Background worker coordinating chunked OTA memory dumps (SRAM, Flash) via CoAP commands.
*   **[`message-cache.js`](lib/message-cache.js):** Transmit caches that temporarily store outbound commands until a battery-operated device wakes up.
*   **[`message-router/`](lib/message-router/):** Core router coordinating inbound/outbound messaging (`index.js`, `uplink.js`, `downlink.js`).
*   **[`metrics.js`](lib/metrics.js):** Exposes runtime diagnostic metrics.
*   **[`mqtt-client.js`](lib/mqtt-client.js):** Establishes connectivity to the local MQTT broker.
*   **[`mqtt-commands.js`](lib/mqtt-commands.js):** Translates incoming MQTT topic requests into CoAP downlinks.
*   **[`mqtt-ha-discovery.js`](lib/mqtt-ha-discovery.js):** Registers entities dynamically with Home Assistant.
*   **[`mqtt-publisher.js`](lib/mqtt-publisher.js):** Publishes state changes to MQTT.
*   **[`ota-sync.js`](lib/ota-sync.js):** Synchronizes and deploys web & mobile OTA update bundles.
*   **[`owd-detector.js`](lib/owd-detector.js):** Computes open window triggers based on rapid temperature drops.
*   **[`packet-worker.js`](lib/packet-worker.js):** Subprocess executing packet processing safely.
*   **[`presence-helper.js`](lib/presence-helper.js):** Evaluates home presence state from connected mobile geofencing reports.
*   **[`proxy-manager.js`](lib/proxy-manager.js):** Manages proxy routing to Tado cloud.
*   **[`state-restore.js`](lib/state-restore.js) & [`state-snapshot.js`](lib/state-snapshot.js):** Orchestrates full environment snapshot backups, imports, and exports.
*   **[`tlv.js`](lib/tlv.js):** Encoders/decoders for Tag-Length-Value (TLV) payload buffers.
*   **[`utils.js`](lib/utils.js):** Basic data transformations and buffer reconstruction helpers.
*   **[`weather.js`](lib/weather.js):** Fetches regional meteorological data for weather-compensation adjustments.
*   **[`worker-pool.js`](lib/worker-pool.js):** Coordinates worker threads for parallel packet parsing.
*   **[`ws-bridge.js`](lib/ws-bridge.js):** Encoders and decoders for the WS binary frame wrappers.
*   **[`zone-state-schema.js`](lib/zone-state-schema.js):** Holds schema metadata representing structural layouts of Zone State TLVs.

### 3.2 Mobile & Setup REST API Route Handlers (`ws-server/api/routes/`)
The web backend endpoints and portal endpoints are listed below:

*   **[`auth.js`](api/routes/auth.js):** Handles OAuth2 credential verification, access token generation, and mobile device authorization (subdivided under `api/routes/auth/` into `oauth-flows.js`, `tokens.js`, and `sessions.js`).
*   **[`bridges.js`](api/routes/bridges.js):** Manages online/offline states of connected Internet Bridges.
*   **[`devices.js`](api/routes/devices.js):** Operates hardware registers, checks firmware status, and reads battery states of Valve Actuators.
*   **[`graphql.js`](api/routes/graphql.js):** Processes GraphQL queries.
*   **[`heating.js`](api/routes/heating.js):** Configures advanced zone heating setups, target temperatures, and hot water settings.
*   **[`homes.js`](api/routes/homes.js):** Central controller managing user homes, address registration, geofencing parameters, and heating control models. Subdivided into logical sub-routers under `api/routes/homes/` (including `base.js`, `heating.js`, `weather.js`, `users.js`, `energy.js`, `incident.js`, and `helpers.js`).
*   **[`mobileDevices.js`](api/routes/mobileDevices.js):** Registers mobile phones and handles geofence reports.
*   **[`ota.js`](api/routes/ota.js):** Serves frontend web and Capacitor mobile OTA update bundles.
*   **[`setup-mqtt.js`](api/routes/setup-mqtt.js):** Manages MQTT broker configuration and home deletion/reset procedures.
*   **[`setup-snapshots.js`](api/routes/setup-snapshots.js):** Manages state backup, import, export, and restores.
*   **[`setup.js`](api/routes/setup.js):** Central mount point routing to administrative sub-routers under `api/routes/setup/`:
    *   `portal.js`: Entrypoint for the Setup Portal, subdivided into logical sub-routers under `api/routes/setup/portal/` (including `auth.js`, `tools.js`, and `dashboard.js`).
    *   `homes.js`: Admin options for proxying, traffic logging, and Home Assistant discovery settings.
    *   `settings.js`: Configures MQTT parameters and triggers server restarts.
    *   `system.js`: Manages whitelisting, battery chemical type, travel limits, users, and TOTP 2FA.
    *   `emulated.js`: Manages ESP32 hardware nodes and virtual emulated devices.
*   **[`sse.js`](api/routes/sse.js):** Implements Server-Sent Events (SSE) to push real-time UI updates to client apps.
*   **[`tanoclo.js`](api/routes/tanoclo.js):** Custom endpoints exposing raw JSON snapshots of active boilers, zones, and device states.
*   **[`users.js`](api/routes/users.js):** Registers and updates system-wide user credentials, profiles, and access authorization.
*   **[`zones.js`](api/routes/zones.js):** Central controller managing active smart schedules and zone bindings. Subdivided into logical helpers under `api/routes/zones/` (including `base.js`, `devices.js`, `helpers.js`, `owd.js`, `reports.js`, `schedule.js`, and `state.js`).

---

## 4. Setup & Execution

### 4.1 Prerequisites
Ensure the target environment has **Node.js** and **MariaDB / MySQL** installed.

### 4.2 Local Running & Execution
Install dependencies and launch the server:
```bash
# 1. Navigate to directory
cd ws-server

# 2. Install dependencies
npm install

# 3. Configure environment variables (example)
$env:DB_HOST="127.0.0.1"
$env:DB_NAME="tanoclo"
$env:DB_USER="tanoclo"
$env:DB_PASS="your_database_password"
$env:WS_PORT="988"
$env:HTTP_API_PORT="3111"
$env:LOG_LEVEL="debug"

# 4. Launch the application
npm start
```

### 4.3 Automated Verification Tests
The server features test suites executed via **Vitest** and standalone verification runners:
*   **Unit Tests:** Verifies CoAP parsing, deduplication, TLV binary translations, WS bridge structures, and battery estimates.
    ```bash
    npx vitest run test/test_unit
    ```
    *(or `npm run test:unit`)*
*   **Integration & API Tests:** Runs database, routing, and REST API test suites.
    ```bash
    npx vitest run test/test_api_routes
    npx vitest run test/test_command_api
    ```
*   **End-to-End WebSocket & Push Runners:** Standalone runners validating frame roundtrips and command dispatch.
    ```bash
    npm run test:e2e        # node test/test_e2e_roundtrip.js
    npm run test:e2e:push   # node test/test_e2e_push_verify.js
    npm run test:ws         # node test/test_ws_comprehensive.js
    ```
*   **Comprehensive Test Suite:** Runs all Vitest test suites.
    ```bash
    npx vitest run
    ```
*Note: Tests must be executed using `npx vitest run`.*

### 4.4 Test Configuration (`test_config.json`)
Copy the template from `test/test_config.json.template` to `test/test_config.json` and fill in your local database credentials to run integration tests.

---

## 5. Administrative Setup & Seeding Application

The **TaNoClo Setup Portal** (accessible at `https://setup.{domain}`) is the administrative control center and initialization engine.

### 5.1 Seeding from Tado Cloud
To import your existing Tado home structure:
1.  Open the Setup Portal, log in, and navigate to the seeding section.
2.  Click **Start Tado Import**. An OAuth Device Authorization code is fetched from `login.tado.com`.
3.  Open the displayed URL, log in with your Tado credentials, and approve the request.
4.  TaNoClo automatically imports homes, zones, device registers, schedules, and active users, placing them into your local database.

### 5.1a Setting Up Without the Tado Cloud
To start from an empty home instead of an import (for example with a bridge that runs a self-hosted firmware):
1.  In the Setup Portal, open **Homes**, enter a name (and optionally a time zone, default `Europe/Brussels`) under **Add Home**, and the home's location, and click **Add home**. Homes made here get ids from 2000000000 upwards, far above tado's own sequential home ids, so a later import does not collide with them.
    The location feeds the weather (outdoor temperature, solar intensity, air quality) and geofencing, so it is required. Type the address and click **Search** (the server asks OpenStreetMap's Nominatim, sending only the typed address; pick the right match when there are several), or click **Use my location** to take the browser's position (needs a browser that allows it on this page), or type the latitude and longitude. A home's location can be changed later with **Change** under **Location** in its row; a home at latitude 0, longitude 0 is shown as not set.
2.  In the new home's row, enter the bridge serial (`IB` and 10 digits, on the label under the bridge) in the **IB Serial** column and click **Add bridge**. The bridge can then authenticate. If the WebSocket whitelist is in use, the bridge and its home are added to it; an empty whitelist stays empty, so every bridge stays allowed.
3.  Optionally, click **Add a user for this home** (or open **Users**) to create the home's first app user.

The bridge then pairs its devices itself; each device is registered in the bridge's home at its first message.

### 5.2 Setup & State Capture Flow (Proxy Interception)
To fully configure your local server with active schedules and zones:
1.  **Configure local DNS routing**: Redirect `tanoclo.tado.lan` to point to the `ws-server` IP.
2.  **Enable Proxy to Cloud**: Log into the Setup Portal, go to the Home Dashboard, and enable the proxy option. This tunnels your Internet Bridge communication back to the real Tado Cloud. Changing proxy modes automatically resets Internet Bridge WebSocket sessions to ensure a clean re-handshake.
3.  **Start State Capture**: Navigate to **State Snapshot** and click **Start Capture**.
4.  **Verify Device Check-In**: Let the devices check-in normally through the proxy, automatically recording configurations, active zones, and schedule blocks.
5.  **Disable Proxy**: Turn off the proxy mode to disconnect from Tado's cloud and run 100% locally.

### 5.3 Setup Portal Capabilities
The Setup Portal provides a comprehensive web management suite for system administrators:

*   **Home Management & Cloud Importer**:
    *   View all managed homes, device counts, zone counts, associated Internet Bridges, and linked administrator accounts.
    *   **OAuth Cloud Import**: 1-click import replicating home structures, zones, device bindings, smart schedules, and user accounts directly from Tado Cloud.
    *   **Proxy Toggling & Traffic Logging**: Individually toggle Cloud Proxy mode and append-only raw traffic capture per home.
    *   **Zone Configuration Protection**: Toggle read-only zone configuration lock per home to prevent accidental schedule or zone overrides.
    *   **Map Services**: Configure CARTO Basemaps API key for watermark-free geofencing maps.
    *   **Home Assistant Auto-Discovery Control**: Enable or disable MQTT entity discovery on a per-home basis.
    *   **Home Deletion & Reset**: Safely purge or reset managed homes and cascade-delete associated devices and metrics.
*   **Actuator Limits Tuning**:
    *   Configure mechanical travel step limits for Smart Radiator Thermostats (VA02) including Fully Extended (Limit Low), Fully Retracted (Limit High), and Calibration Drive Constant.
    *   Set battery chemical profile (Alkaline vs Rechargeable NiMH) for accurate discharge curves.
*   **WebSocket Whitelisting**:
    *   Restrict incoming Internet Bridge connections to an explicit whitelist of Home IDs and Bridge serial numbers.
    *   Block unauthorized hardware from attaching to the local WebSocket listener.
*   **User Administration**:
    *   Manage local user profiles, home assignments, and update account passwords.
*   **Security & 2FA Management**:
    *   Change setup portal master administrator credentials.
    *   Configure Time-based One-Time Password (TOTP) two-factor authentication (2FA) with standard authenticator app QR code setup and secret key provisioning.
*   **Real-Time Hex Message Decoder**:
    *   Paste raw hexadecimal packet buffers to disassemble framing layers in real-time.
    *   Decodes 28-byte WebSocket bridge headers, RFC 7252 CoAP methods/paths/tokens/options, and recursively unpacks Tag-Length-Value (TLV) payload buffers with human-readable label lookups against the local FID catalog.
*   **System Settings & MQTT Configuration**:
    *   Configure MQTT broker endpoints, authentication, and port settings with an integrated connection tester.
    *   Configure data retention cleanup periods for device measurements, zone measurements, and weather logs.
    *   Toggle interactive OpenAPI / Swagger documentation at `/api/docs`.
    *   Manage frontend OTA auto-updates from the GitHub OTA branch with a manual *Sync Frontend Now* trigger.
    *   Adjust runtime log levels (`debug`, `info`, `warn`, `error`) and trigger server container restarts directly from the dashboard.
*   **Emulated Devices & Hardware Node Registry**:
    *   Register and manage ESP32 hardware emulator nodes with IP/port configuration and live ping health checks.
    *   Configure and rotate shared API keys (`X-ESP-API-Key`) securing HTTP communications between `ws-server` and the ESP32 `tado_emulator` web server.
    *   Create and provision virtual emulated devices (`RU...`) across registered nodes.
    *   Trigger automated over-the-air RF pairing routines directly from the browser.
    *   Inject dynamic telemetry (ambient temperature, relative humidity, battery voltage) in real-time.
    *   Synchronize, re-pair, or unpair virtual devices from node NVRAM and the server database.
*   **State Snapshot (Backup & Recovery)**:
    *   **Live Capture**: Real-time progress matrix monitoring incoming CoAP config packets while in proxy mode.
    *   **1-Click JSON Export**: Download complete snapshots of home configurations (devices, zones, circuits, schedules, topology).
    *   **1-Click Restore & Import**: Upload and apply saved JSON state snapshots to restore complete home setups instantaneously.