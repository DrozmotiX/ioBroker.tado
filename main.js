'use strict';

const utils = require('@iobroker/adapter-core');
const TadoApi = require('./lib/tadoApi.js');
const jsonExplorer = require('iobroker-jsonexplorer');
const state_attr = require(`${__dirname}/lib/state_attr.js`); // Load attribute library
const dns = require('node:dns').promises;
const https = require('node:https');
const axios = require('axios');
const { version } = require('./package.json');

const TOKEN_EXPIRATION_WINDOW = 10;
const TOKEN_API_TIMEOUT = 10000; // 10s
const TOKEN_BASE_URL = `https://login.tado.com/oauth2`;
const TADO_X_URL = `https://hops.tado.com`;
const CLIENT_ID = `1bb50063-6b0c-4d11-bd99-387f4a91cc46`;
const DEBOUNCE_TIME = 750; // 750ms debouncing (waiting if further calls come in and just execute the last one)
const DELAY_AFTER_CALL = 300; // 300ms pause between api calls


/**
 * Performs a dependency-free connectivity check.
 *
 * The previous @esm2cjs/is-online implementation uses got/p-cancelable. Under
 * retry/timeout races that dependency can attach an onCancel handler after its
 * promise has already settled, producing an unhandled rejection that terminates
 * the adapter process. A native DNS lookup has no cancellable-promise layer.
 *
 * @returns {Promise<boolean>}
 */
async function legacyIsOnline() {
    try {
        await dns.lookup('login.tado.com');
        return true;
    } catch {
        return false;
    }
}

/**
 * Creates a keyed async debouncer. All callers for a key are settled with the
 * result of the latest invocation. Calls for different homes/rooms stay
 * independent.
 *
 * lodash.debounce only retains the latest argument list. When resolve/reject
 * callbacks are passed as arguments, promises belonging to superseded calls
 * remain pending forever. This implementation keeps every waiter.
 *
 * @param {( ...args: any[]) => Promise<any>} worker
 * @param {number} waitMs
 */
function createKeyedAsyncDebouncer(worker, waitMs) {
    const pending = new Map();

    const invoke = (key, ...args) =>
        new Promise((resolve, reject) => {
            let entry = pending.get(key);
            if (!entry) {
                entry = { timer: null, args, waiters: [] };
                pending.set(key, entry);
            }
            entry.args = args;
            entry.waiters.push({ resolve, reject });
            if (entry.timer) {
                clearTimeout(entry.timer);
            }
            entry.timer = setTimeout(async () => {
                pending.delete(key);
                try {
                    const result = await worker(...entry.args);
                    for (const waiter of entry.waiters) waiter.resolve(result);
                } catch (error) {
                    for (const waiter of entry.waiters) waiter.reject(error);
                }
            }, waitMs);
        });

    invoke.cancel = () => {
        for (const entry of pending.values()) {
            if (entry.timer) clearTimeout(entry.timer);
            for (const waiter of entry.waiters) waiter.resolve(undefined);
        }
        pending.clear();
    };

    return invoke;
}

const axiosInstanceToken = axios.create({
    timeout: TOKEN_API_TIMEOUT,
    baseURL: TOKEN_BASE_URL,
});

let polling; // Polling timer
let outdated = {
    // ${homeId}.Mobile_Devices
    manageMobileDevices: {
        isOutdated: false,
        lastUpdate: 0,
        intervall: 60,
    },
    // ${homeId}.Weather
    manageWeather: {
        isOutdated: false,
        lastUpdate: 0,
        intervall: 10,
    },
    // ${homeId}.Rooms
    manageZones: {
        isOutdated: false,
        lastUpdate: 0,
        intervall: 60,
    },
    // ${homeId}.Rooms.${zoneId}.devices.${deviceId}.offset
    manageTemperatureOffset: {
        isOutdated: false,
        lastUpdate: 0,
        intervall: 60 * 24,
    },
    // ${homeId}.Rooms.${zoneId}.timeTables
    manageTimeTables: {
        isOutdated: false,
        lastUpdate: 0,
        intervall: 60 * 24,
    },
    // ${homeId}.Rooms.${zoneId}.awayConfig
    manageAwayConfiguration: {
        isOutdated: false,
        lastUpdate: 0,
        intervall: 60 * 24,
    },
    // ${homeId}.Home.state
    manageHomeState: {
        isOutdated: false,
        lastUpdate: 0,
        intervall: 60,
    },
};

for (let key in outdated) {
    outdated[key].intervall = outdated[key].intervall * 60 * 1000;
}

class Tado extends utils.Adapter {
    /**
     * @param {Partial<ioBroker.AdapterOptions>} [options]
     */
    constructor(options) {
        // @ts-expect-error Call super constructor
        super({
            ...options,
            name: 'tado',
        });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.on('message', this.onMessage.bind(this));
        jsonExplorer.init(this, state_attr);
        this.lastupdate = 0;
        this.retryCount = 0;
        this.apiCallinExecution = false;
        this.intervall_time = 60 * 1000;
        this.oldStatesVal = {};
        this.isTadoX = false;
        this.connectivityState = true;
        this.isShuttingDown = false;
        this.connectivityCheckPromise = null;
        this._pendingConnectivityDelays = new Set();
        this._connectivityAbortController = null;
        this.numberOfCalls = { day: new Date().getDate(), calls: 0 };
        // data objects
        this.getMeData = null;
        this.homeData = null;
        this.zonesData = {};
        this.timeTablesData = {};
        this.awayConfigurationData = {};
        this.roomCapabilities = {};
        // token
        this.device_code = '';
        this.uri4token = '';
        this.accessToken = {};
        this.refreshTokenInProgress = false;
        this.shouldRefreshToken = false;
        this.refreshTokenPromise = null;

        this.api = new TadoApi(this, DELAY_AFTER_CALL); // pause between calls
        this.debouncedSetZoneOverlay = createKeyedAsyncDebouncer(
            (homeId, zoneId, config) => this._setZoneOverlay(homeId, zoneId, config),
            DEBOUNCE_TIME,
        );
        this.debouncedSetManualControlTadoX = createKeyedAsyncDebouncer(
            (homeId, roomId, power, temperature, terminationMode, boostMode, durationInSeconds) =>
                this._setManualControlTadoX(homeId, roomId, power, temperature, terminationMode, boostMode, durationInSeconds),
            DEBOUNCE_TIME,
        );
    }
    delay(ms) {
        return new Promise(resolve => {
            let settled = false;

            const timer = this.setTimeout(() => {
                if (settled) {
                    return;
                }

                settled = true;
                this._pendingConnectivityDelays.delete(cancel);
                resolve(true);
            }, ms);

            const cancel = () => {
                if (settled) {
                    return;
                }

                settled = true;
                this.clearTimeout(timer);
                this._pendingConnectivityDelays.delete(cancel);
                resolve(false);
            };

            this._pendingConnectivityDelays.add(cancel);

            if (this.isShuttingDown) {
                cancel();
            }
        });
    }

    async checkHttpsReachability(host, timeoutMs = 5000, signal) {
        if (signal?.aborted) {
            return {
                success: false,
                error: 'ABORTED',
            };
        }

        return new Promise(resolve => {
            let settled = false;
            let abortHandler;

            const finish = result => {
                if (settled) {
                    return;
                }

                settled = true;

                if (signal && abortHandler) {
                    signal.removeEventListener(
                        'abort',
                        abortHandler,
                    );
                }

                req.removeAllListeners('timeout');
                req.removeAllListeners('error');

                resolve(result);
            };

            const req = https.request(
                {
                    host,
                    port: 443,
                    method: 'HEAD',
                    path: '/',
                    timeout: timeoutMs,
                    agent: false,
                    headers: {
                        Connection: 'close',
                    },
                },
                res => {
                    res.resume();

                    finish({
                        success: true,
                        statusCode: res.statusCode,
                    });
                },
            );

            req.on('timeout', () => {
                req.destroy();

                finish({
                    success: false,
                    error: 'TIMEOUT',
                });
            });

            req.on('error', error => {
                finish({
                    success: false,
                    error: error.code || error.message,
                });
            });

            if (signal) {
                abortHandler = () => {
                    req.destroy();

                    finish({
                        success: false,
                        error: 'ABORTED',
                    });
                };

                signal.addEventListener(
                    'abort',
                    abortHandler,
                    { once: true },
                );
            }

            req.end();
        });
    }

    async _isOnlineInternal() {
        const hosts = [
            'login.tado.com',
            'hops.tado.com',
        ];

        this._connectivityAbortController =
            new AbortController();

        const signal =
            this._connectivityAbortController.signal;

        for (let attempt = 1; attempt <= 3; attempt++) {
            if (this.isShuttingDown) {
                return false;
            }

            for (const host of hosts) {
                try {
                    const dnsResult =
                        await dns.lookup(host);

                    if (this.isShuttingDown) {
                        return false;
                    }

                    this.log.debug(
                        `[Connectivity] DNS OK: ${host} -> ${dnsResult.address}`,
                    );

                    const httpsResult =
                        await this.checkHttpsReachability(
                            host,
                            5000,
                            signal,
                        );

                    if (this.isShuttingDown) {
                        return false;
                    }

                    this.log.debug(
                        `[Connectivity] HTTPS OK: ${host} -> ${httpsResult.statusCode}`,
                    );

                    if (httpsResult.success) {
                        this.connectivityState = true;
                        return true;
                    }
                } catch (error) {
                    this.log.debug(
                        `[Connectivity] DNS FAILED: ${host} (${error.code || error.message})`,
                    );
                }
            }

            if (attempt < 3) {
                const completed =
                    await this.delay(
                        1000 * Math.pow(2, attempt - 1),
                    );

                if (!completed) {
                    return false;
                }
            }
        }

        if (!this.isShuttingDown) {
            this.connectivityState = false;
        }

        return false;
    }

    async isOnline() {
        if (this.connectivityCheckPromise) {
            return this.connectivityCheckPromise;
        }

        this.connectivityCheckPromise =
            this._isOnlineInternal();

        try {
            return await this.connectivityCheckPromise;
        } finally {
            this.connectivityCheckPromise = null;
        }
    }
    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        try {
            jsonExplorer.sendVersionInfo(version);
            this.log.info(`Started with JSON-Explorer version ${jsonExplorer.version}`);

            // read config
            this.logCalls = this.config.logCalls || false;
            this.logCallsDetail = this.config.logCallsDetail || false;
            this.intervall_time = Math.max(60, Number(this.config.standard) || Number(this.config.intervall) || 60) * 1000;
            outdated.manageMobileDevices.intervall = (Number(this.config.mobildevices) || 0) * 60 * 1000;
            outdated.manageWeather.intervall = (Number(this.config.weather) || 0) * 60 * 1000;
            outdated.manageZones.intervall = (Number(this.config.zones) || 0) * 60 * 1000;
            outdated.manageTemperatureOffset.intervall = (Number(this.config.temperatureOffset) || 0) * 60 * 1000;
            outdated.manageHomeState.intervall = (Number(this.config.homeState) || 0) * 60 * 1000;
            outdated.manageAwayConfiguration.intervall = (Number(this.config.awayConfiguration) || 0) * 60 * 1000;
            outdated.manageTimeTables.intervall = (Number(this.config.timeTables) || 0) * 60 * 1000;

            for (let key in outdated) {
                if (outdated[key].intervall === 0) {
                    outdated[key].intervall = 999999999999999;
                }
                this.debugLog(`${key}: ${outdated[key].intervall}`);
            }

            const tokenObject = await this.getObjectAsync('_config');
            this.debugLog(`T-Object from config is ${JSON.stringify(tokenObject)}`);
            this.accessToken = tokenObject && tokenObject.native && tokenObject.native.tokenSet ? tokenObject.native.tokenSet : null;
            this.debugLog(`accessT is ${JSON.stringify(this.accessToken)}`);
            if (!this.accessToken || typeof this.accessToken !== 'object') {
                this.accessToken = {};
            }
            if (!this.accessToken.token || typeof this.accessToken.token !== 'object') {
                this.accessToken.token = {};
            }
            if (!this.accessToken.token.refresh_token) {
                this.accessToken.token.refresh_token = '';
            }

            await this._safeStateSetCreate('info.connection', 'connection', false);
            await this.connect();
        } catch (error) {
            this.log.error(`Issue in onReady(): ${error?.stack || error?.message || error}`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    async onMessage(msg) {
        try {
            if (typeof msg === 'object' && msg.command) {
                switch (msg.command) {
                    case 'auth1': {
                        this.debugLog(`Received token creation Step 1 message`);
                        axiosInstanceToken
                            .post(`/device_authorize?client_id=${CLIENT_ID}&scope=offline_access`, null)
                            .then(responseRaw => {
                                let response = responseRaw.data;
                                this.log.debug(`Response token Step 1 is ${JSON.stringify(response)}`);
                                this.device_code = response.device_code;
                                this.uri4token = response.verification_uri_complete;
                                msg.callback &&
                                    this.sendTo(
                                        msg.from,
                                        msg.command,
                                        { error: `Copy address in your browser and proceed ${this.uri4token}` },
                                        msg.callback,
                                    );
                                this.log.info(`Copy address in your browser and proceed ${this.uri4token}`);
                                this.debugLog('token Step 1 done');
                            })
                            .catch(async error => {
                                this.log.error(`Error at token creation Step 1 ${error}`);
                                if (error?.response?.data) {
                                    this.log.error(`${error} with response ${JSON.stringify(error.response.data)}`);
                                }
                                if (error?.message) {
                                    error.message = `CreateT Step1 failed: ${error.message}`;
                                }
                                if (error instanceof Error) {
                                    await this.errorHandling(error);
                                }
                            });
                        break;
                    }
                    case 'auth2': {
                        this.debugLog(`Received token step 2 message`);
                        if (!this.device_code) {
                            this.log.error('Step 1 was not executed, but step 2 started! Please start/restart with Step 1.');
                            break;
                        }
                        const uri = `/token?client_id=${CLIENT_ID}&device_code=${encodeURIComponent(this.device_code)}&grant_type=urn:ietf:params:oauth:grant-type:device_code`;
                        this.debugLog(`token Step 2 Url is /token?client_id=${CLIENT_ID}&device_code=***&grant_type=urn:ietf:params:oauth:grant-type:device_code`);
                        axiosInstanceToken
                            .post(uri, null)
                            .then(async responseRaw => {
                                this.debugLog(`Response token Step 2 is ${JSON.stringify(responseRaw.data)}`);
                                await this.manageNewToken(responseRaw.data);
                                msg.callback && this.sendTo(msg.from, msg.command, { error: `Done! Adapter starts now...` }, msg.callback);
                                this.log.info(`Token process done! Adapter starts now...`);
                                this.debugLog('token Step 2 done');
                                await this.connect();
                            })
                            .catch(async error => {
                                this.log.error(`Error at token creation Step 2 ${error}`);
                                if (error?.response?.data) {
                                    let message = JSON.stringify(error.response.data);
                                    if (message.includes('authorization_pending')) {
                                        this.log.error(
                                            `Step 1 not completed. Open link '${this.uri4token}' in your browser and follow described steps on webpage`,
                                        );
                                        return;
                                    }
                                    this.log.error(`${error} with response ${JSON.stringify(error.response.data)}`);
                                }
                                if (error?.message) {
                                    error.message = `CreateT Step2 failed: ${error.message}`;
                                }
                                if (error instanceof Error) {
                                    await this.errorHandling(error);
                                }
                            });
                        break;
                    }
                }
            }
        } catch (error) {
            this.log.error(`Issue at token process: ${error}`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback
     */
    onUnload(callback) {
        this.isShuttingDown = true;

        if (this._connectivityAbortController) {
            this._connectivityAbortController.abort();
        }

        for (const cancel of [
            ...this._pendingConnectivityDelays,
        ]) {
            cancel();
        }

        this._pendingConnectivityDelays.clear();

        try {
            if (polling) {
                this.clearTimeout(polling);
                polling = null;
            }
            this.debouncedSetZoneOverlay?.cancel?.();
            this.debouncedSetManualControlTadoX?.cancel?.();
            this.log.info('cleaned everything up...');
            callback();
        } catch {
            callback();
        }
    }

    //////////////////////////////////////////////////////////////////////
    /* ON STATE CHANGE													*/
    //////////////////////////////////////////////////////////////////////

    /**
     * @param {string} id
     * @param {ioBroker.State} state
     * @param {string} homeId
     * @param {string} roomId
     * @param {string} deviceId
     * @param {string} statename
     * @param {string} beforeStatename
     */
    async onStateChangeTadoX(id, state, homeId, roomId, deviceId, statename, beforeStatename) {
        try {
            this.debugLog(`${id} changed`);
            const [temperature, mode, power, remainingTimeInSeconds, nextTimeBlockStart, boostMode] = await Promise.all([
                this.getStateAsync(`${homeId}.Rooms.${roomId}.setting.temperature.value`),
                this.getStateAsync(`${homeId}.Rooms.${roomId}.manualControlTermination.controlType`),
                this.getStateAsync(`${homeId}.Rooms.${roomId}.setting.power`),
                this.getStateAsync(`${homeId}.Rooms.${roomId}.manualControlTermination.remainingTimeInSeconds`),
                this.getStateAsync(`${homeId}.Rooms.${roomId}.nextTimeBlock.start`),
                this.getStateAsync(`${homeId}.Rooms.${roomId}.boostMode`),
            ]);

            const set_boostMode = getStateValue(boostMode, false, toBoolean);
            const parsedRemaining = getStateValue(remainingTimeInSeconds, 1800, val => parseInt(val.toString(), 10));
            const set_remainingTimeInSeconds = Number.isNaN(parsedRemaining) ? 1800 : parsedRemaining;
            const parsedTemp = getStateValue(temperature, 20, val => parseFloat(val.toString()));
            const set_temp = Number.isNaN(parsedTemp) ? 20 : parsedTemp;
            const set_NextTimeBlockStartExists = getStateValue(nextTimeBlockStart, false, () => true); // return always true if exists
            let set_power = getStateValue(power, 'OFF', val => val.toString().toUpperCase());
            let set_terminationMode = getStateValue(mode, 'NO_OVERLAY', val => val.toString().toUpperCase());
            let offSet, deviceID;

            this.debugLog(`boostMode is: ${set_boostMode}`);
            this.debugLog(`Power is: ${set_power}`);
            this.debugLog(`Temperature is: ${set_temp}`);
            this.debugLog(`Termination mode is: ${set_terminationMode}`);
            this.debugLog(`RemainingTimeInSeconds is: ${set_remainingTimeInSeconds}`);
            this.debugLog(`NextTimeBlockStart exists: ${set_NextTimeBlockStartExists}`);
            this.debugLog(`DevicId is: ${deviceId}`);

            switch (statename) {
                case 'power':
                    if (set_terminationMode == 'NO_OVERLAY') {
                        if (set_power == 'ON') {
                            this.debugLog(`Overlay cleared for room '${roomId}' in home '${homeId}'`);
                            await this.setResumeRoomScheduleTadoX(homeId, roomId);
                            break;
                        } else {
                            set_terminationMode = 'MANUAL';
                        }
                    }

                    await this.setManualControlTadoX(
                        homeId,
                        roomId,
                        set_power,
                        set_temp,
                        set_terminationMode,
                        set_boostMode,
                        set_remainingTimeInSeconds,
                    );
                    if (set_power == 'OFF') {
                        await this._safeStateSetCreate(`${homeId}.Rooms.${roomId}.setting.temperature.value`, 'value', null);
                    }
                    break;

                case 'value':
                    if (beforeStatename != 'temperature') {
                        this.log.warn(`Change of ${id} ignored`);
                        break;
                    }

                    if (set_terminationMode == 'NO_OVERLAY') {
                        if (set_NextTimeBlockStartExists) {
                            set_terminationMode = 'NEXT_TIME_BLOCK';
                        } else {
                            set_terminationMode = 'MANUAL';
                        }
                    }
                    set_power = 'ON';
                    await this.setManualControlTadoX(
                        homeId,
                        roomId,
                        set_power,
                        set_temp,
                        set_terminationMode,
                        set_boostMode,
                        set_remainingTimeInSeconds,
                    );
                    break;

                case 'boost':
                    if (state.val == true) {
                        await this.setBoostTadoX(homeId);
                        await this._safeSleep(1000);
                        await this.create_state(id, 'boost', false);
                    }
                    break;

                case 'resumeScheduleHome':
                    if (state.val == true) {
                        await this.setResumeHomeScheduleTadoX(homeId);
                        await this._safeSleep(1000);
                        await this.create_state(id, 'resumeScheduleHome', false);
                    }
                    break;

                case 'resumeScheduleRoom':
                    if (state.val == true) {
                        await this.setResumeRoomScheduleTadoX(homeId, roomId);
                        await this._safeSleep(1000);
                        await this.create_state(id, 'resumeScheduleRoom', false);
                    }
                    break;

                case 'allOff':
                    if (state.val == true) {
                        await this.setAllOffTadoX(homeId);
                        await this._safeSleep(1000);
                        await this.create_state(id, 'allOff', false);
                    }
                    break;

                case 'remainingTimeInSeconds':
                    set_terminationMode = 'TIMER';
                    await this.setManualControlTadoX(
                        homeId,
                        roomId,
                        set_power,
                        set_temp,
                        set_terminationMode,
                        set_boostMode,
                        set_remainingTimeInSeconds,
                    );
                    break;

                case 'controlType':
                    if (beforeStatename != 'manualControlTermination') {
                        this.log.warn(`Change of ${id} ignored`);
                        break;
                    }
                    await this.setManualControlTadoX(
                        homeId,
                        roomId,
                        set_power,
                        set_temp,
                        set_terminationMode,
                        set_boostMode,
                        set_remainingTimeInSeconds,
                    );
                    break;

                case 'temperatureOffset':
                    if (state.val == null) {
                        this.log.warn('No valid value for offset found, ignored!');
                        break;
                    }
                    offSet = parseFloat(String(state.val));
                    if (Number.isNaN(offSet)) {
                        this.log.warn(`Invalid numeric value '${state.val}' for offset, ignored!`);
                        break;
                    }
                    deviceID = beforeStatename;
                    this.debugLog(`Offset new is ${offSet}`);
                    this.debugLog(`DeviceId is ${deviceID}`);
                    await this.setOffSetTadoX(homeId, deviceID, offSet);
                    break;
            }
        } catch (error) {
            this.log.error(`Issue at state change (TadoX): ${error}`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param {string} id
     * @param {ioBroker.State | null | undefined} state
     */
    async onStateChange(id, state) {
        if (state) {
            // The state was changed
            if (state.ack === false) {
                if (this.oldStatesVal[id] === state.val) {
                    this.debugLog(`State ${id} did not change, value is ${state.val}. No further actions!`);
                    return;
                }
                try {
                    this.debugLog('GETS INTERESSTING!!!');
                    const idSplitted = id.split('.');
                    if (idSplitted.length < 4) {
                        this.debugLog(`Ignoring state change for short/system ID '${id}'`);
                        return;
                    }
                    const homeId = idSplitted[2];
                    const zoneId = idSplitted[4];
                    const deviceId = idSplitted[6];
                    const statename = idSplitted[idSplitted.length - 1];
                    const beforeStatename = idSplitted[idSplitted.length - 2];
                    this.debugLog(`Attribute '${id}' changed. '${statename}' will be checked.`);

                    if (statename != 'meterReadings' && statename != 'presence') {
                        if (this.isTadoX) {
                            await this.onStateChangeTadoX(id, state, homeId, zoneId, deviceId, statename, beforeStatename);
                            return;
                        }
                    }

                    if (statename == 'meterReadings') {
                        let meterReadings = {};
                        try {
                            meterReadings = JSON.parse(String(state.val));
                        } catch (error) {
                            this.log.error(`'${state.val}' is not a valid JSON for meterReadings - ${error}`);
                            return;
                        }
                        if (meterReadings.date && meterReadings.reading) {
                            let date = String(meterReadings.date);
                            if (typeof meterReadings.reading != 'number') {
                                this.log.error('meterReadings.reading is not a number!');
                                return;
                            }
                            let regEx = /^\d{4}-\d{2}-\d{2}$/;
                            if (!date.match(regEx)) {
                                this.log.error('meterReadings.date has other format than YYYY-MM-DD');
                                return;
                            }
                            await this.setReading(homeId, meterReadings);
                        } else {
                            this.log.error('meterReadings does not contain date and reading');
                            return;
                        }
                    } else if (statename == 'offsetCelsius') {
                        let set_offset = getStateValue(state, 0, val => parseFloat(String(val)));
                        if (Number.isNaN(set_offset)) {
                            this.log.warn(`Invalid numeric value '${state.val}' for offsetCelsius, ignored!`);
                            return;
                        }
                        this.debugLog(`Offset changed for device '${deviceId}' in home '${homeId}' to value '${set_offset}'`);
                        await this.setTemperatureOffset(homeId, zoneId, deviceId, set_offset);
                    } else if (statename == 'childLockEnabled') {
                        let set_childLockEnabled = getStateValue(state, false, toBoolean);
                        this.debugLog(`ChildLockEnabled changed for device '${deviceId}' in home '${homeId}' to value '${set_childLockEnabled}'`);
                        await this.setChildLock(homeId, zoneId, deviceId, set_childLockEnabled);
                    } else if (statename == 'tt_id') {
                        let set_tt_id = getStateValue(state, 0, val => parseInt(String(val), 10));
                        if (Number.isNaN(set_tt_id)) {
                            this.log.warn(`Invalid numeric value '${state.val}' for tt_id, ignored!`);
                            return;
                        }
                        this.debugLog(`TimeTable changed for room '${zoneId}' in home '${homeId}' to value '${set_tt_id}'`);
                        await this.setActiveTimeTable(homeId, zoneId, set_tt_id);
                    } else if (statename == 'presence') {
                        let set_presence = getStateValue(state, 'HOME', val => val.toString().toUpperCase());
                        this.debugLog(`Presence changed in home '${homeId}' to value '${set_presence}'`);
                        await this.setPresenceLock(homeId, set_presence);
                    } else if (statename == 'masterswitch') {
                        let set_masterswitch = getStateValue(state, 'unknown', val => val.toString().toUpperCase());
                        this.debugLog(`Masterswitch changed in home '${homeId}' to value '${set_masterswitch}'`);
                        await this.setMasterSwitch(set_masterswitch);
                        await this.sleep(1000);
                        await this.setState(`${homeId}.Home.masterswitch`, '', true);
                    } else if (statename == 'activateOpenWindow') {
                        this.debugLog(`Activate Open Window for room '${zoneId}' in home '${homeId}'`);
                        await this.setActivateOpenWindow(homeId, zoneId);
                    } else if (
                        idSplitted[idSplitted.length - 2] === 'openWindowDetection' &&
                        (statename == 'openWindowDetectionEnabled' || statename == 'timeoutInSeconds')
                    ) {
                        const openWindowDetectionEnabled = await this.getStateAsync(
                            `${homeId}.Rooms.${zoneId}.openWindowDetection.openWindowDetectionEnabled`,
                        );
                        const openWindowDetectionTimeoutInSeconds = await this.getStateAsync(
                            `${homeId}.Rooms.${zoneId}.openWindowDetection.timeoutInSeconds`,
                        );
                        let set_openWindowDetectionEnabled = getStateValue(openWindowDetectionEnabled, false, toBoolean);
                        let set_openWindowDetectionTimeoutInSeconds = getStateValue(openWindowDetectionTimeoutInSeconds, 900, Number);

                        this.debugLog(`Open Window Detection enabled: ${set_openWindowDetectionEnabled}`);
                        this.debugLog(`Open Window Detection Timeout is: ${set_openWindowDetectionTimeoutInSeconds}`);

                        this.debugLog(`Changing open window detection for '${zoneId}' in home '${homeId}'`);
                        await this.setOpenWindowDetectionSettings(homeId, zoneId, {
                            enabled: set_openWindowDetectionEnabled,
                            timeoutInSeconds: set_openWindowDetectionTimeoutInSeconds,
                        });
                    } else {
                        if (!zoneId) {
                            this.debugLog(`Ignoring unhandled non-zone state change '${id}'`);
                            return;
                        }
                        const [type, temperature, mode, power, durationInSeconds, nextTimeBlockStart] = await Promise.all([
                            this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.type`),
                            this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.temperature.celsius`),
                            this.getStateAsync(`${homeId}.Rooms.${zoneId}.overlay.termination.typeSkillBasedApp`),
                            this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.power`),
                            this.getStateAsync(`${homeId}.Rooms.${zoneId}.overlay.termination.durationInSeconds`),
                            this.getStateAsync(`${homeId}.Rooms.${zoneId}.nextTimeBlock.start`),
                        ]);

                        let acMode, fanLevel, horizontalSwing, verticalSwing, fanSpeed, swing, light;

                        const set_type = getStateValue(type, 'HEATING', val => val.toString().toUpperCase());
                        const parsedDuration = getStateValue(durationInSeconds, 1800, val => parseInt(val.toString(), 10));
                        const set_durationInSeconds = Number.isNaN(parsedDuration) ? 1800 : parsedDuration;
                        const parsedTemp = getStateValue(temperature, 20, val => parseFloat(val.toString()));
                        let set_temp = Number.isNaN(parsedTemp) ? 20 : parsedTemp;
                        let set_power = getStateValue(power, 'OFF', val => val.toString().toUpperCase());
                        let set_mode = getStateValue(mode, 'NO_OVERLAY', val => val.toString().toUpperCase());
                        const set_NextTimeBlockStartExists = getStateValue(nextTimeBlockStart, false, () => true); // return always true if exists

                        if (set_type == 'AIR_CONDITIONING') {
                            [acMode, fanSpeed, fanLevel, horizontalSwing, verticalSwing, swing, light] = await Promise.all([
                                this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.mode`),
                                this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.fanSpeed`),
                                this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.fanLevel`),
                                this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.horizontalSwing`),
                                this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.verticalSwing`),
                                this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.swing`),
                                this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.light`),
                            ]);
                        }
                        const set_acMode =
                            acMode === undefined ? 'NOT_AVAILABLE' : getStateValue(acMode, 'COOL', val => val.toString().toUpperCase());
                        const set_fanSpeed =
                            fanSpeed === undefined ? 'NOT_AVAILABLE' : getStateValue(fanSpeed, 'AUTO', val => val.toString().toUpperCase());
                        const set_fanLevel =
                            fanLevel === undefined ? 'NOT_AVAILABLE' : getStateValue(fanLevel, 'AUTO', val => val.toString().toUpperCase());
                        const set_horizontalSwing =
                            horizontalSwing === undefined
                                ? 'NOT_AVAILABLE'
                                : getStateValue(horizontalSwing, 'OFF', val => val.toString().toUpperCase());
                        const set_verticalSwing =
                            verticalSwing === undefined ? 'NOT_AVAILABLE' : getStateValue(verticalSwing, 'OFF', val => val.toString().toUpperCase());
                        const set_swing = swing === undefined ? 'NOT_AVAILABLE' : getStateValue(swing, 'OFF', val => val.toString().toUpperCase());
                        const set_light = light === undefined ? 'NOT_AVAILABLE' : getStateValue(light, 'OFF', val => val.toString().toUpperCase());

                        this.debugLog(`Type is: ${set_type}`);
                        this.debugLog(`Power is: ${set_power}`);
                        this.debugLog(`Temperature is: ${set_temp}`);
                        this.debugLog(`Execution mode (typeSkillBasedApp) is: ${set_mode}`);
                        this.debugLog(`DurationInSeconds is: ${set_durationInSeconds}`);
                        this.debugLog(`NextTimeBlockStart exists: ${set_NextTimeBlockStartExists}`);
                        this.debugLog(`Mode is: ${set_acMode}`);
                        this.debugLog(`FanSpeed is: ${set_fanSpeed}`);
                        this.debugLog(`FanLevel is: ${set_fanLevel}`);
                        this.debugLog(`HorizontalSwing is: ${set_horizontalSwing}`);
                        this.debugLog(`VerticalSwing is: ${set_verticalSwing}`);
                        this.debugLog(`Swing is: ${set_swing}`);
                        this.debugLog(`Light is: ${set_light}`);

                        let shouldSetOverlay = false;
                        switch (statename) {
                            case 'overlayClearZone':
                                this.debugLog(`Overlay cleared for room '${zoneId}' in home '${homeId}'`);
                                await this.setClearZoneOverlay(homeId, zoneId);
                                break;

                            case 'fahrenheit': // do the same as with celsius but just convert to celsius
                            case 'celsius':
                                if (statename == 'fahrenheit') {
                                    const fahrenheitVal = Number(state.val);
                                    if (Number.isNaN(fahrenheitVal)) {
                                        this.log.warn(`Invalid numeric value '${state.val}' for fahrenheit, ignored!`);
                                        break;
                                    }
                                    set_temp = Math.round((5 / 9) * (fahrenheitVal - 32) * 10) / 10;
                                }
                                if (set_mode == 'NO_OVERLAY') {
                                    if (set_NextTimeBlockStartExists) {
                                        set_mode = 'NEXT_TIME_BLOCK';
                                    } else {
                                        set_mode = 'MANUAL';
                                    }
                                }
                                set_power = 'ON';
                                this.debugLog(`Temperature changed for room '${zoneId}' in home '${homeId}' to '${set_temp}'`);
                                shouldSetOverlay = true;
                                break;

                            case 'durationInSeconds':
                                set_mode = 'TIMER';
                                await this.setState(`${homeId}.Rooms.${zoneId}.overlay.termination.typeSkillBasedApp`, set_mode, true);
                            // fallthrough
                            case 'fanSpeed':
                            case 'mode':
                            case 'fanLevel':
                            case 'swing':
                            case 'light':
                            case 'horizontalSwing':
                            case 'verticalSwing':
                                shouldSetOverlay = true;
                                break;

                            case 'typeSkillBasedApp':
                                if (set_mode == 'NO_OVERLAY') {
                                    break;
                                }
                                this.debugLog(`TypeSkillBasedApp changed for room '${zoneId}' in home '${homeId}' to '${set_mode}'`);
                                if (set_mode == 'MANUAL') {
                                    await this.setState(`${homeId}.Rooms.${zoneId}.overlay.termination.expiry`, null, true);
                                    await this.setState(`${homeId}.Rooms.${zoneId}.overlay.termination.durationInSeconds`, null, true);
                                    await this.setState(`${homeId}.Rooms.${zoneId}.overlay.termination.remainingTimeInSeconds`, null, true);
                                }
                                shouldSetOverlay = true;
                                break;

                            case 'power':
                                if (set_mode == 'NO_OVERLAY') {
                                    if (set_power == 'ON') {
                                        this.debugLog(`Overlay cleared for room '${zoneId}' in home '${homeId}'`);
                                        await this.setClearZoneOverlay(homeId, zoneId);
                                    } else {
                                        set_mode = 'MANUAL';
                                        this.debugLog(
                                            `Power changed for room '${zoneId}' in home '${homeId}' to '${state.val}' and temperature '${set_temp}' and mode '${set_mode}'`,
                                        );
                                        shouldSetOverlay = true;
                                    }
                                } else {
                                    this.debugLog(
                                        `Power changed for room '${zoneId}' in home '${homeId}' to '${state.val}' and temperature '${set_temp}' and mode '${set_mode}'`,
                                    );
                                    shouldSetOverlay = true;
                                }
                                break;

                            default:
                        }
                        if (shouldSetOverlay) {
                            this.debugLog(`Calling setZoneOverlay for room '${zoneId}' in home '${homeId}' due to change in '${statename}'`);
                            await this.setZoneOverlay(homeId, zoneId, {
                                power: set_power,
                                temperature: set_temp,
                                typeSkillBasedApp: set_mode,
                                durationInSeconds: set_durationInSeconds,
                                type: set_type,
                                acMode: set_acMode,
                                fanLevel: set_fanLevel,
                                horizontalSwing: set_horizontalSwing,
                                verticalSwing: set_verticalSwing,
                                fanSpeed: set_fanSpeed,
                                swing: set_swing,
                                light: set_light,
                            });
                        }
                    }
                    this.debugLog('State change detected from different source than adapter');
                    this.debugLog(`state ${id} changed: ${state.val} (ack = ${state.ack})`);
                } catch (error) {
                    this.log.error(`Issue at state change: ${error}`);
                    if (error instanceof Error) {
                        await this.errorHandling(error);
                    }
                }
            } else {
                this.oldStatesVal[id] = state.val;
            }
        } else {
            this.debugLog(`state ${id} deleted`);
        }
    }

    //////////////////////////////////////////////////////////////////////
    /* SET API CALLS														*/
    //////////////////////////////////////////////////////////////////////
    /**
     * @param {string} homeId
     * @param {string} roomId
     * @param {string} power
     * @param {number} temperature
     * @param {string} terminationMode
     * @param {boolean} boostMode
     * @param {number} durationInSeconds
     */
    async setManualControlTadoX(homeId, roomId, power, temperature, terminationMode, boostMode, durationInSeconds) {
        return this.debouncedSetManualControlTadoX(
            `${homeId}:${roomId}`,
            homeId,
            roomId,
            power,
            temperature,
            terminationMode,
            boostMode,
            durationInSeconds,
        );
    }

    /**
     * @param {string} homeId
     * @param {string} roomId
     * @param {string} power
     * @param {number} temperature
     * @param {string} terminationMode
     * @param {boolean} boostMode
     * @param {number} durationInSeconds
     */
    async _setManualControlTadoX(homeId, roomId, power, temperature, terminationMode, boostMode, durationInSeconds) {
        try {
            if (power != 'ON' && power != 'OFF') {
                throw new Error(`Power has value ${power} but should have the value 'ON' or 'OFF'.`);
            }
            if (terminationMode != 'NEXT_TIME_BLOCK' && terminationMode != 'MANUAL' && terminationMode != 'TIMER') {
                throw new Error(`TerminationMode has value ${terminationMode} but should have 'NEXT_TIME_BLOCK' or 'MANUAL' or 'TIMER'.`);
            }
            temperature = Math.round(temperature * 10) / 10;

            let payload = {};
            payload.termination = {};
            payload.termination.type = terminationMode;
            payload.setting = {};
            payload.setting.power = power;
            payload.setting.isBoost = toBoolean(boostMode);

            if (power == 'OFF') {
                payload.setting.temperature = null;
            } else {
                payload.setting.temperature = {};
                payload.setting.temperature.value = temperature;
            }

            if (terminationMode == 'TIMER') {
                payload.termination.durationInSeconds = durationInSeconds;
            }

            this.debugLog(`setManualControlTadoX() payload is ${JSON.stringify(payload)}`);
            let apiResponse = await this.api.apiCall(`${TADO_X_URL}/homes/${homeId}/rooms/${roomId}/manualControl`, 'post', payload);
            this.debugLog(`setManualControlTadoX() response is ${JSON.stringify(apiResponse)}`);
            await this.manageRoomStatesTadoX(homeId, roomId);
        } catch (error) {
            this.log.error(`Issue at setManualControlTadoX(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     * @param {string} deviceID
     * @param {number} offSet offset of the device
     */
    async setOffSetTadoX(homeId, deviceID, offSet) {
        try {
            offSet = Math.round(offSet * 10) / 10;
            if (offSet < -10 || offSet > 10) {
                this.log.warn('Temperature offset should be between -10.0 and 10.0');
                await this.sleep(3000);
                await this.manageRoomsTadoX(homeId);
                return;
            }
            const payload = { temperatureOffset: offSet };
            let apiResponse = await this.api.apiCall(`${TADO_X_URL}/homes/${homeId}/roomsAndDevices/devices/${deviceID}`, 'patch', payload);
            this.debugLog(`setOffSetTadoX() response is ${JSON.stringify(apiResponse)}`);
            await this.sleep(5000);
            await this.manageRoomsTadoX(homeId);
        } catch (error) {
            this.log.error(`Issue at setOffSetTadoX(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     * @param {string} roomId
     */
    async setResumeRoomScheduleTadoX(homeId, roomId) {
        try {
            let apiResponse = await this.api.apiCall(`${TADO_X_URL}/homes/${homeId}/rooms/${roomId}/resumeSchedule`, 'post');
            this.debugLog(`setResumeRoomScheduleTadoX() response is ${JSON.stringify(apiResponse)}`);
            await this.manageRoomStatesTadoX(homeId, roomId);
        } catch (error) {
            this.log.error(`Issue at setResumeRoomScheduleTadoX(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     */
    async setResumeHomeScheduleTadoX(homeId) {
        try {
            let apiResponse = await this.api.apiCall(`${TADO_X_URL}/homes/${homeId}/quickActions/resumeSchedule`, 'post');
            this.debugLog(`setResumeHomeScheduleTadoX() response is ${JSON.stringify(apiResponse)}`);
            await this.manageRoomsTadoX(homeId);
        } catch (error) {
            this.log.error(`Issue at setResumeHomeScheduleTadoX(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     */
    async setBoostTadoX(homeId) {
        try {
            let apiResponse = await this.api.apiCall(`${TADO_X_URL}/homes/${homeId}/quickActions/boost`, 'post');
            this.debugLog(`setBoostTadoX() response is ${JSON.stringify(apiResponse)}`);
            await this.manageRoomsTadoX(homeId);
        } catch (error) {
            this.log.error(`Issue at setBoostTadoX(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     */
    async setAllOffTadoX(homeId) {
        try {
            let apiResponse = await this.api.apiCall(`${TADO_X_URL}/homes/${homeId}/quickActions/allOff`, 'post');
            this.debugLog(`setAllOffTadoX() response is ${JSON.stringify(apiResponse)}`);
            await this.manageRoomsTadoX(homeId);
        } catch (error) {
            this.log.error(`Issue at setAllOffTadoX(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     */
    async setClearZoneOverlay(homeId, zoneId) {
        const url = `/api/v2/homes/${homeId}/zones/${zoneId}/overlay`;
        try {
            if (!(await this.isOnline())) {
                this.debugLog(`Skipping ${url} in setClearZoneOverlay(): no internet connection detected`);
                return;
            }

            await this.api.apiCall(url, 'delete');
            this.debugLog(`Called 'DELETE ${url}'`);

            await this._safeSetLastStartTime();
            await this.manageZoneStates(homeId, zoneId);

            this.debugLog('checkExpire() at setClearZoneOverlay() started');
            await this._safeCheckExpire(`${homeId}.Rooms.${zoneId}.overlay.*`);
        } catch (error) {
            const msg = error instanceof Error ? error.stack || error.message : String(error);
            this.log.error(`Issue at setClearZoneOverlay(): ${msg}`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     * @param {string} deviceId
     * @param {number} set_offset
     */
    async setTemperatureOffset(homeId, zoneId, deviceId, set_offset) {
        if (!set_offset) {
            set_offset = 0;
        }
        if (set_offset <= -10 || set_offset > 10) {
            this.log.warn('Offset out of range +/-10°');
        }
        set_offset = Math.round(set_offset * 100) / 100;

        const offset = {
            celsius: Math.min(10, Math.max(-9.99, set_offset)),
        };

        try {
            if (!(await this.isOnline())) {
                throw new Error('No internet connection detected!');
            }
            let apiResponse = await this.api.apiCall(`/api/v2/devices/${deviceId}/temperatureOffset`, 'put', offset);
            this.debugLog(`API 'temperatureOffset' for home '${homeId}' and deviceID '${deviceId}' with body ${JSON.stringify(offset)} called.`);
            this.debugLog(`Response from 'temperatureOffset' is ${JSON.stringify(apiResponse)}`);
            if (apiResponse) {
                await this.manageTemperatureOffset(homeId, zoneId, deviceId, apiResponse);
            }
        } catch (error) {
            let eMsg = `Issue at setTemperatureOffset: '${error}'. Based on body ${JSON.stringify(offset)}`;
            this.log.error(eMsg);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     * @param {number} timetableId
     */
    async setActiveTimeTable(homeId, zoneId, timetableId) {
        if (!timetableId) {
            timetableId = 0;
        }
        if (!(timetableId == 0 || timetableId == 1 || timetableId == 2)) {
            this.log.error(`Invalid value '${timetableId}' for state 'timetable_id'. Allowed values are '0', '1' and '2'.`);
            return;
        }
        const timeTable = {
            id: timetableId,
        };
        let apiResponse;
        this.debugLog(`setActiveTimeTable JSON ${JSON.stringify(timeTable)}`);
        try {
            if (!(await this.isOnline())) {
                throw new Error('No internet connection detected!');
            }
            apiResponse = await this.api.apiCall(`/api/v2/homes/${homeId}/zones/${zoneId}/schedule/activeTimetable`, 'put', timeTable);

            if (apiResponse) {
                await this.manageTimeTables(homeId, zoneId, apiResponse);
            }
            this.debugLog(`API 'activeTimetable' for home '${homeId}' and zone '${zoneId}' with body ${JSON.stringify(timeTable)} called.`);
            this.debugLog(`Response from 'setActiveTimeTable' is ${JSON.stringify(apiResponse)}`);
        } catch (error) {
            let eMsg = `Issue at setActiveTimeTable: '${error}'. Based on body ${JSON.stringify(timeTable)}`;
            this.log.error(eMsg);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     * @param {string} homePresence
     */
    async setPresenceLock(homeId, homePresence) {
        if (!homePresence) {
            homePresence = 'HOME';
        }
        if (homePresence !== 'HOME' && homePresence !== 'AWAY' && homePresence !== 'AUTO') {
            this.log.error(`Invalid value '${homePresence}' for state 'homePresence'. Allowed values are HOME, AWAY and AUTO.`);
            return;
        }
        const homeState = {
            homePresence: homePresence.toUpperCase(),
        };
        let apiResponse;
        this.debugLog(`homePresence JSON ${JSON.stringify(homeState)}`);
        try {
            if (!(await this.isOnline())) {
                throw new Error('No internet connection detected!');
            }
            if (homePresence === 'AUTO') {
                apiResponse = await this.api.apiCall(`/api/v2/homes/${homeId}/presenceLock`, 'delete');
            } else {
                apiResponse = await this.api.apiCall(`/api/v2/homes/${homeId}/presenceLock`, 'put', homeState);
            }
            await this.manageHomeState(homeId);
            this.debugLog(`API 'state' for home '${homeId}' with body ${JSON.stringify(homeState)} called.`);
            this.debugLog(`Response from 'presenceLock' is ${JSON.stringify(apiResponse)}`);
        } catch (error) {
            let eMsg = `Issue at setPresenceLock: '${error}'. Based on body ${JSON.stringify(homeState)}`;
            this.log.error(eMsg);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * Sets the zone overlay with the given options.
     *
     * @param {string} homeId
     * @param {string} zoneId
     * @param {object} options
     * @param {string} options.power
     * @param {number} options.temperature
     * @param {string} options.typeSkillBasedApp
     * @param {number} options.durationInSeconds
     * @param {string} options.type
     * @param {string} options.acMode
     * @param {string} options.fanLevel
     * @param {string} options.horizontalSwing
     * @param {string} options.verticalSwing
     * @param {string} options.fanSpeed
     * @param {string} options.swing
     * @param {string} options.light
     */
    async setZoneOverlay(homeId, zoneId, options) {
        const power = options.power.toUpperCase();
        const temperature = Math.round((options.temperature ?? 20) * 100) / 100;
        const typeSkillBasedApp = options.typeSkillBasedApp.toUpperCase();
        const durationInSeconds = Math.max(10, options.durationInSeconds);
        const type = options.type.toUpperCase();
        const fanSpeed = options.fanSpeed.toUpperCase();
        const acMode = options.acMode.toUpperCase();
        const fanLevel = options.fanLevel.toUpperCase();
        const horizontalSwing = options.horizontalSwing.toUpperCase();
        const verticalSwing = options.verticalSwing.toUpperCase();
        const swing = options.swing.toUpperCase();
        const light = options.light.toUpperCase();

        let config = {
            setting: {
                type: type,
            },
        };

        try {
            config.setting.power = power;
            if (typeSkillBasedApp != 'NO_OVERLAY') {
                config.termination = {};
                config.termination.typeSkillBasedApp = typeSkillBasedApp;
                if (typeSkillBasedApp != 'TIMER') {
                    config.termination.durationInSeconds = null;
                } else {
                    config.termination.durationInSeconds = durationInSeconds;
                }
            }
            if (type != 'HEATING' && type != 'AIR_CONDITIONING' && type != 'HOT_WATER') {
                this.log.error(`Invalid value '${type}' for state 'type'. Supported values are HOT_WATER, AIR_CONDITIONING and HEATING`);
                return;
            }
            if (power != 'ON' && power != 'OFF') {
                this.log.error(`Invalid value '${power}' for state 'power'. Supported values are ON and OFF`);
                return;
            }
            if (
                typeSkillBasedApp != 'TIMER' &&
                typeSkillBasedApp != 'MANUAL' &&
                typeSkillBasedApp != 'NEXT_TIME_BLOCK' &&
                typeSkillBasedApp != 'NO_OVERLAY' &&
                typeSkillBasedApp != 'TADO_MODE'
            ) {
                this.log.error(
                    `Invalid value '${typeSkillBasedApp}' for state 'typeSkillBasedApp'. Allowed values are TIMER, MANUAL and NEXT_TIME_BLOCK`,
                );
                return;
            }

            this.debugLog(`Room capabilities: ${JSON.stringify(this.roomCapabilities)}`);
            if (!this.roomCapabilities || !this.roomCapabilities[zoneId]) {
                this.log.error(`No room capabilities found for room '${zoneId}'. Capabilities looks like '${JSON.stringify(this.roomCapabilities)}'`);
                this.sendSentryWarn('Capabilities for zone not found');
                return;
            }

            let capType = this.roomCapabilities[zoneId].type;
            if (capType && capType != type) {
                this.log.error(`Type ${type} not valid. Type ${capType} expected.`);
                return;
            }

            if (type == 'HEATING' && power == 'ON') {
                let capMinTemp, capMaxTemp;
                if (this.roomCapabilities[zoneId].temperatures && this.roomCapabilities[zoneId].temperatures.celsius) {
                    capMinTemp = this.roomCapabilities[zoneId].temperatures.celsius.min;
                    capMaxTemp = this.roomCapabilities[zoneId].temperatures.celsius.max;
                }

                if (capMinTemp != undefined && capMaxTemp != undefined) {
                    if (temperature > capMaxTemp || temperature < capMinTemp) {
                        this.log.error(`Temperature of ${temperature}°C outside supported range of ${capMinTemp}°C to ${capMaxTemp}°C`);
                        return;
                    }
                    config.setting.temperature = {};
                    config.setting.temperature.celsius = temperature;
                }
            }

            if (type == 'HOT_WATER' && power == 'ON') {
                let capCanSetTemperature = this.roomCapabilities[zoneId].canSetTemperature;
                let capMinTemp, capMaxTemp;
                if (this.roomCapabilities[zoneId].temperatures && this.roomCapabilities[zoneId].temperatures.celsius) {
                    capMinTemp = this.roomCapabilities[zoneId].temperatures.celsius.min;
                    capMaxTemp = this.roomCapabilities[zoneId].temperatures.celsius.max;
                }

                if (capCanSetTemperature == true) {
                    if (capMinTemp != undefined && capMaxTemp != undefined) {
                        if (temperature > capMaxTemp || temperature < capMinTemp) {
                            this.log.error(`Temperature of ${temperature}°C outside supported range of ${capMinTemp}°C to ${capMaxTemp}°C`);
                            return;
                        }
                    }
                    config.setting.temperature = {};
                    config.setting.temperature.celsius = temperature;
                }
            }

            if (type == 'AIR_CONDITIONING' && power == 'ON') {
                if (!this.roomCapabilities[zoneId][acMode]) {
                    this.log.error(`AC-Mode ${acMode} not supported! Capabilities looks like ${JSON.stringify(this.roomCapabilities)}`);
                    this.sendSentryWarn('Capabilities for acMode not found');
                    return;
                }
                config.setting.mode = acMode;
                let capMinTemp, capMaxTemp;
                if (this.roomCapabilities[zoneId][acMode].temperatures && this.roomCapabilities[zoneId][acMode].temperatures.celsius) {
                    capMinTemp = this.roomCapabilities[zoneId][acMode].temperatures.celsius.min;
                    capMaxTemp = this.roomCapabilities[zoneId][acMode].temperatures.celsius.max;
                }
                let capHorizontalSwing = this.roomCapabilities[zoneId][acMode].horizontalSwing;
                let capVerticalSwing = this.roomCapabilities[zoneId][acMode].verticalSwing;
                let capFanLevel = this.roomCapabilities[zoneId][acMode].fanLevel;
                let capFanSpeeds = this.roomCapabilities[zoneId][acMode].fanSpeeds;
                let capSwings = this.roomCapabilities[zoneId][acMode].swings;
                let capLight = this.roomCapabilities[zoneId][acMode].light;

                if (capMinTemp != undefined && capMaxTemp != undefined) {
                    if (temperature > capMaxTemp || temperature < capMinTemp) {
                        this.log.error(`Temperature of ${temperature}°C outside supported range of ${capMinTemp}°C to ${capMaxTemp}°C`);
                        return;
                    }
                    config.setting.temperature = {};
                    config.setting.temperature.celsius = temperature;
                }
                if (capHorizontalSwing) {
                    if (!capHorizontalSwing.includes(horizontalSwing)) {
                        this.log.error(
                            `Invalid value '${horizontalSwing}' for state 'horizontalSwing'. Allowed values are ${JSON.stringify(capHorizontalSwing)}`,
                        );
                        return;
                    }
                    config.setting.horizontalSwing = horizontalSwing;
                }
                if (capVerticalSwing) {
                    if (!capVerticalSwing.includes(verticalSwing)) {
                        this.log.error(
                            `Invalid value '${verticalSwing}' for state 'verticalSwing'. Allowed values are ${JSON.stringify(capVerticalSwing)}`,
                        );
                        return;
                    }
                    config.setting.verticalSwing = verticalSwing;
                }
                if (capFanSpeeds) {
                    if (!capFanSpeeds.includes(fanSpeed)) {
                        this.log.error(`Invalid value '${fanSpeed}' for state 'fanSpeed'. Allowed values are ${JSON.stringify(capFanSpeeds)}`);
                        return;
                    }
                    config.setting.fanSpeed = fanSpeed;
                }
                if (capFanLevel) {
                    if (!capFanLevel.includes(fanLevel)) {
                        this.log.error(`Invalid value '${fanLevel}' for state 'fanLevel'. Allowed values are ${JSON.stringify(capFanLevel)}`);
                        return;
                    }
                    config.setting.fanLevel = fanLevel;
                }
                if (capSwings) {
                    if (!capSwings.includes(swing)) {
                        this.log.error(`Invalid value '${swing}' for state 'swing'. Allowed values are ${JSON.stringify(capSwings)}`);
                        return;
                    }
                    config.setting.swing = swing;
                }
                if (capLight) {
                    if (!capLight.includes(light)) {
                        this.log.error(`Invalid value '${light}' for state 'light'. Allowed values are ${JSON.stringify(capLight)}`);
                        return;
                    }
                    config.setting.light = light;
                }
            }

            let result = await this.setZoneOverlayDebounced(homeId, zoneId, config);
            this.debugLog(`API 'ZoneOverlay' for home '${homeId}' and zone '${zoneId}' with body ${JSON.stringify(config)} called.`);

            if (result == null) {
                throw new Error('Result of setZoneOverlay is null');
            }

            if (!result.setting || typeof result.setting !== 'object') {
                result.setting = {};
            }
            if (result.setting.temperature == null) {
                result.setting.temperature = {};
                result.setting.temperature.celsius = null;
                result.setting.temperature.fahrenheit = null;
            }
            await this._safeSetLastStartTime();
            await this._safeTraverseJson(result, `${homeId}.Rooms.${zoneId}.overlay`, true, true, 2);
            await this._safeTraverseJson(result.setting, `${homeId}.Rooms.${zoneId}.setting`, true, true, 2);
            this.debugLog('CheckExpire() at setZoneOverlay() started');
            await this._safeCheckExpire(`${homeId}.Rooms.${zoneId}.overlay.*`);
        } catch (error) {
            this.log.error(`Issue at setZoneOverlay: '${error}'. Based on config ${JSON.stringify(config)}`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * executes the API call after 750ms. If during this time another call is requested, the timer resets.
     * To avoid multiple API calls
     *
     * @param {string} homeId
     * @param {string} zoneId
     * @param {object} config
     */
    async setZoneOverlayDebounced(homeId, zoneId, config) {
        return this.debouncedSetZoneOverlay(`${homeId}:${zoneId}`, homeId, zoneId, config);
    }

    async _setZoneOverlay(homeId, zoneId, config) {
        try {
            this.log.debug(`Calling API for setZoneOverlay with config: ${JSON.stringify(config)}`);
            const apiResponse = await this.api.apiCall(`/api/v2/homes/${homeId}/zones/${zoneId}/overlay`, 'put', config, 'setZoneOverlayPool');
            this.log.debug(`API response for setZoneOverlay: ${JSON.stringify(apiResponse)}`);
            return apiResponse;
        } catch (error) {
            this.log.error(`Error in _setZoneOverlay: ${error}`);
            throw error;
        }
    }

    /**
     * Calls the "Active Open Window" endpoint. If the tado thermostat did not detect an open window, the call does nothing.
     *
     * @param {string} homeId
     * @param {string} zoneId
     */
    async setActivateOpenWindow(homeId, zoneId) {
        try {
            let url = `/api/v2/homes/${homeId}/zones/${zoneId}/state/openWindow/activate`;
            if (!(await this.isOnline())) {
                throw new Error('No internet connection detected!');
            }
            await this.api.apiCall(url, 'post');
            this.debugLog(`Called 'POST ${url}'`);
            await this._safeSetLastStartTime();
            await this.manageZoneStates(homeId, zoneId);
            await this._safeCheckExpire(`${homeId}.Rooms.${zoneId}.openWindow.*`);
        } catch (error) {
            this.log.error(`Issue at activateOpenWindow(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     * @param {any} config Payload needs to be an object like this {"enabled":true,"timeoutInSeconds":960}
     */
    async setOpenWindowDetectionSettings(homeId, zoneId, config) {
        try {
            let url = `/api/v2/homes/${homeId}/zones/${zoneId}/openWindowDetection`;
            if (!(await this.isOnline())) {
                throw new Error('No internet connection detected!');
            }
            await this.api.apiCall(url, 'put', config);
            await this._safeSetLastStartTime();
            await this.manageZoneStates(homeId, zoneId);
            await this._safeCheckExpire(`${homeId}.Rooms.${zoneId}.openWindowDetection.*`);
        } catch (error) {
            this.log.error(`Issue at setOpenWindowDetectionSettings(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     * @param {string} deviceId
     * @param {boolean} enabled
     */
    async setChildLock(homeId, zoneId, deviceId, enabled) {
        try {
            let url = `/api/v2/devices/${deviceId}/childLock`;
            if (!(await this.isOnline())) {
                throw new Error('No internet connection detected!');
            }
            await this.api.apiCall(url, 'put', { childLockEnabled: enabled });
            await this._safeSetLastStartTime();
            await this.manageZoneStates(homeId, zoneId);
            await this._safeCheckExpire(`${homeId}.Rooms.${zoneId}.devices.${deviceId}.childLockEnabled`);
        } catch (error) {
            this.log.error(`Issue at setChildLock(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} HomeId
     * @param {any} [reading]
     */
    async setReading(HomeId, reading) {
        try {
            let result = await this.api.apiCall(
                `https://energy-insights.tado.com/api/homes/${HomeId}/meterReadings`,
                'post',
                reading,
            );
            this.debugLog(`setReading executed with result ${JSON.stringify(result)}`);
            await this._safeSleep(1000);
            await this.create_state(`${HomeId}.meterReadings`, 'meterReadings', JSON.stringify({}));
        } catch (error) {
            this.log.error(`Issue at setReading(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    //////////////////////////////////////////////////////////////////////
    /* Manage Methods														*/
    //////////////////////////////////////////////////////////////////////
    /**
     * @param {string} homeId
     */
    async manageRoomsTadoX(homeId) {
        try {
            const rooms = await this.getRoomsTadoX(homeId);
            const roomsAndDevices = await this.getRoomsAndDevicesTadoX(homeId);

            if (!Array.isArray(rooms)) {
                throw new Error(`Invalid rooms response in manageRoomsTadoX for home ${homeId}`);
            }
            if (!roomsAndDevices || !Array.isArray(roomsAndDevices.rooms)) {
                throw new Error(`Invalid roomsAndDevices response in manageRoomsTadoX for home ${homeId}`);
            }

            this.debugLog(`Rooms object is ${JSON.stringify(rooms)}`);
            this.debugLog(`RoomsAndDevices object is ${JSON.stringify(roomsAndDevices)}`);

            rooms.boost = false;
            rooms.resumeScheduleHome = false;
            rooms.allOff = false;

            const roomsById = new Map();
            for (const room of rooms) {
                if (room && typeof room === 'object') {
                    const key = room.id ?? room.roomId;
                    if (key != undefined) {
                        roomsById.set(key, room);
                    }
                }
            }

            for (let i = 0; i < roomsAndDevices.rooms.length; i++) {
                const devRoom = roomsAndDevices.rooms[i];
                if (!devRoom || typeof devRoom !== 'object') {
                    continue;
                }

                const targetRoom = roomsById.get(devRoom.roomId) ?? rooms[i];
                if (!targetRoom || typeof targetRoom !== 'object') {
                    this.log.warn(`No matching room entry found for TadoX roomId ${devRoom.roomId}`);
                    continue;
                }

                if (targetRoom.boostMode == null) {
                    targetRoom.boostMode = {
                        type: null,
                        projectedExpiry: null,
                    };
                }

                if (targetRoom.manualControlTermination == null) {
                    targetRoom.manualControlTermination = {
                        projectedExpiry: null,
                        remainingTimeInSeconds: null,
                        controlType: null,
                    };
                } else {
                    targetRoom.manualControlTermination.controlType = targetRoom.manualControlTermination.type;
                    delete targetRoom.manualControlTermination.type;
                }

                targetRoom.balanceControl = targetRoom.balanceControl == null ? {} : targetRoom.balanceControl;
                targetRoom.openWindow = targetRoom.openWindow == null ? {} : targetRoom.openWindow;
                targetRoom.awayMode = targetRoom.awayMode == null ? {} : targetRoom.awayMode;
                targetRoom.holidayMode = targetRoom.holidayMode == null ? {} : targetRoom.holidayMode;
                targetRoom.nextTimeBlock = targetRoom.nextTimeBlock == null ? {} : targetRoom.nextTimeBlock;
                targetRoom.nextScheduleChange = targetRoom.nextScheduleChange == null ? {} : targetRoom.nextScheduleChange;
            }

            this.debugLog(`Modified rooms object is ${JSON.stringify(rooms)}`);
            await this._safeTraverseJson(rooms, `${homeId}.Rooms`, true, true, 0);

            for (const devRoom of roomsAndDevices.rooms) {
                if (!devRoom || devRoom.roomId == undefined) {
                    continue;
                }

                const roomId = devRoom.roomId;
                const devices = Array.isArray(devRoom.devices) ? devRoom.devices : [];

                for (const device of devices) {
                    if (device && typeof device === 'object' && device.serialNumber != undefined) {
                        device.id = device.serialNumber;
                    }
                }

                this.debugLog(`Devices looks like ${JSON.stringify(devices)}`);
                await this._safeTraverseJson(
                    devices,
                    `${homeId}.Rooms.${roomId}.devices`,
                    true,
                    true,
                    1,
                );

                await this.manageRoomStatesTadoX(homeId, roomId);
            }
        } catch (error) {
            this.log.error(`Error in manageRoomsTadoX for home ${homeId}: ${error?.stack || error?.message || error}`);
            throw error;
        }
    }

    /**
     * @param {string} homeId
     * @param {string} roomId
     */
    async manageRoomStatesTadoX(homeId, roomId) {
        try {
            const roomsAndDevices = await this.getroomsAndDevicesTadoX(homeId, roomId);
            if (!roomsAndDevices || typeof roomsAndDevices !== 'object') {
                throw new Error(`Invalid roomsAndDevices response for home ${homeId}, room ${roomId}`);
            }

            if (roomsAndDevices.boostMode == null) {
                roomsAndDevices.boostMode = {
                    type: null,
                    projectedExpiry: null,
                };
            }
            if (roomsAndDevices.manualControlTermination == null) {
                roomsAndDevices.manualControlTermination = {
                    projectedExpiry: null,
                    remainingTimeInSeconds: null,
                    controlType: null,
                };
            } else {
                roomsAndDevices.manualControlTermination.controlType = roomsAndDevices.manualControlTermination.type;
                delete roomsAndDevices.manualControlTermination.type;
            }
            roomsAndDevices.balanceControl = roomsAndDevices.balanceControl == null ? {} : roomsAndDevices.balanceControl;
            roomsAndDevices.openWindow = roomsAndDevices.openWindow == null ? {} : roomsAndDevices.openWindow;
            roomsAndDevices.awayMode = roomsAndDevices.awayMode == null ? {} : roomsAndDevices.awayMode;
            roomsAndDevices.holidayMode = roomsAndDevices.holidayMode == null ? {} : roomsAndDevices.holidayMode;
            roomsAndDevices.nextTimeBlock = roomsAndDevices.nextTimeBlock == null ? {} : roomsAndDevices.nextTimeBlock;
            roomsAndDevices.nextScheduleChange = roomsAndDevices.nextScheduleChange == null ? {} : roomsAndDevices.nextScheduleChange;
            roomsAndDevices.resumeScheduleRoom = false;

            this.debugLog(`Modified RoomsAndDevices object is ${JSON.stringify(roomsAndDevices)}`);
            await this._safeTraverseJson(roomsAndDevices, `${homeId}.Rooms.${roomId}`, true, true, 0);
        } catch (error) {
            this.log.error(`Error in manageRoomStatesTadoX for home ${homeId}, room ${roomId}: ${error?.stack || error?.message || error}`);
            throw error;
        }
    }

    async refreshData() {
        const now = Date.now();
        let step = 'start';

        for (const key in outdated) {
            if (Object.prototype.hasOwnProperty.call(outdated, key)) {
                outdated[key].isOutdated = now - outdated[key].lastUpdate > outdated[key].intervall;
                this.log.debug(`${key} is outdated: ${outdated[key].isOutdated}`);
            }
        }
        let conn_state = await this.getStateAsync('info.connection');
        if (conn_state) {
            this.debugLog(`info.connection is ${conn_state.val}`);
        }

        try {
            // Get Basic data needed for all other queries and store to global variable
            step = 'getMeData';
            if (this.getMeData == null) {
                this.getMeData = await this.getMe();
            }
            this.debugLog(`GetMe result: ${JSON.stringify(this.getMeData)}`);
            if (!this.getMeData || !Array.isArray(this.getMeData.homes)) {
                throw new Error('getMe_data was null or missing homes');
            }
            // set timestamp for 'Online'-state
            await this._safeSetLastStartTime();

            for (const home of this.getMeData.homes) {
                if (!home || home.id == undefined) {
                    continue;
                }
                const homeId = String(home.id);
                await this.manageWriteJsonRespons(homeId, 'Stage_01_GetMe_Data', this.getMeData);
                await this.setObjectNotExistsAsync(homeId, {
                    type: 'folder',
                    common: {
                        name: homeId,
                    },
                    native: {},
                });

                step = 'DoHome';
                await this.manageHome(homeId);

                step = 'manageMobileDevices';
                if (outdated[step].isOutdated) {
                    outdated[step].lastUpdate = now;
                    await this.manageMobileDevices(homeId);
                    await this._safeCheckExpire(`${homeId}.Mobile_Devices.*`);
                }

                step = 'manageWeather';
                if (outdated[step].isOutdated) {
                    outdated[step].lastUpdate = now;
                    await this.manageWeather(homeId);
                    await this._safeCheckExpire(`${homeId}.Weather.*`);
                }

                step = 'manageZones';
                if (this.isTadoX) {
                    await this.manageRoomsTadoX(homeId);
                } else {
                    await this.manageZones(homeId);
                }
                await this._safeCheckExpire(`${homeId}.Rooms.*.setting.*`);
                await this._safeCheckExpire(`${homeId}.Rooms.*.termination.*`);
                await this._safeCheckExpire(`${homeId}.Rooms.*.*Window*.*`);
                await this._safeCheckExpire(`${homeId}.Rooms.*.nextScheduleChange.*`);
                await this._safeCheckExpire(`${homeId}.Rooms.*.nextTimeBlock.*`);

                step = 'manageHomeState';
                if (outdated[step].isOutdated) {
                    outdated[step].lastUpdate = now;
                    await this.manageHomeState(homeId);
                    await this._safeCheckExpire(`${homeId}.Home.state.*`);
                }
            }

            if (conn_state && conn_state.val === false) {
                this.log.info(`Initialisation finished, connected to Tado cloud service refreshing every ${this.intervall_time / 1000} seconds`);
                await this.setState('info.connection', true, true);
            }

            if (polling) {
                this.clearTimeout(polling);
                polling = null;
            }
            polling = this.setTimeout(() => {
                this.connect();
            }, this.intervall_time);
            this.retryCount = 0;
        } catch (error) {
            this.retryCount = this.retryCount + 1;
            let retryDelay = 60 * this.retryCount;
            let eMsg = `Error in data refresh at step ${step}: ${error}`;
            this.log.error(eMsg);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }

            if (this.retryCount <= 20) {
                this.log.error(`Disconnected from Tado cloud service ..., retry in ${retryDelay} seconds !`);
                await this.setState('info.connection', false, true);
                if (polling) {
                    this.clearTimeout(polling);
                    polling = null;
                }
                polling = this.setTimeout(() => {
                    this.getMeData = null;
                    this.homeData = null;
                    this.roomCapabilities = {};
                    for (let key in outdated) {
                        outdated[key].lastUpdate = 0;
                    }
                    this.connect();
                }, retryDelay * 1000);
            } else {
                this.log.error(`Retry limit reached! No further retries.`);
                await this.setState('info.connection', false, true);
            }
        }
    }

    async connect() {
        try {
            if (!(await this.isOnline())) {
                this.log.warn(`No internet connection detected. Retry in ${this.intervall_time / 1000} seconds.`);
                if (polling) {
                    this.clearTimeout(polling);
                    polling = null;
                }
                polling = this.setTimeout(() => {
                    this.connect();
                }, this.intervall_time);
                return;
            }

            this.debugLog('Internet connection detected. Everything fine!');

            if (!this.accessToken?.token?.refresh_token) {
                this.log.error(`Adapter not running! No token configured. Go to adapter's config page and execute Step 1 and Step 2`);
                return;
            }
            await this.refreshData();
        } catch (error) {
            this.log.error(`Issue at DoConnect(): ${error}`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     */
    async manageHome(homeId) {
        if (this.homeData === null) {
            this.homeData = await this.getHome(homeId);
            if (this.homeData == null || typeof this.homeData !== 'object') {
                throw new Error('home_data is null');
            }
            await this.create_state(`${homeId}.meterReadings`, 'meterReadings', JSON.stringify({}));
            if (this.homeData.generation == 'LINE_X') {
                this.isTadoX = true;
                this.log.info(`TadoX is ${this.isTadoX}`);
            } else {
                this.isTadoX = false;
            }
        }
        this.debugLog(`Home_data Result: ${JSON.stringify(this.homeData)}`);
        if (!this.isTadoX) {
            this.homeData.masterswitch = '';
        }
        await this.manageWriteJsonRespons(homeId, 'Stage_02_HomeData', this.homeData);
        await this._safeTraverseJson(this.homeData, `${homeId}.Home`, true, true, 0);
    }

    /**
     * @param {string} homeId
     */
    async manageWeather(homeId) {
        const weather_data = await this.getWeather(homeId);
        if (weather_data == null) {
            throw new Error('weather_data is null');
        }
        this.debugLog(`Weather_data Result: ${JSON.stringify(weather_data)}`);
        await this.manageWriteJsonRespons(homeId, 'Stage_04_Weather', weather_data);
        await this._safeTraverseJson(weather_data, `${homeId}.Weather`, true, true, 0);
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     * @param {string} deviceId
     * @param {object} [offset]
     */
    async manageTemperatureOffset(homeId, zoneId, deviceId, offset = null) {
        if (offset == null) {
            offset = await this.getTemperatureOffset(deviceId);
        }
        this.debugLog(`Offset Result for DeviceID '${deviceId}': ${JSON.stringify(offset)}`);
        if (offset == null || typeof offset !== 'object') {
            throw new Error('offset is null');
        }
        await this.manageWriteJsonRespons(homeId, `Stage_12_Offset_${homeId}`, offset);
        if (offset.celsius != undefined) {
            offset.offsetCelsius = offset.celsius;
        }
        if (offset.fahrenheit != undefined) {
            offset.offsetFahrenheit = offset.fahrenheit;
        }
        delete offset.celsius;
        delete offset.fahrenheit;
        await this._safeTraverseJson(offset, `${homeId}.Rooms.${zoneId}.devices.${deviceId}.offset`, true, true, 2);
    }

    /**
     * @param {string} homeId
     */
    async manageMobileDevices(homeId) {
        this.MobileDevices_data = await this.getMobileDevices(homeId);
        if (this.MobileDevices_data == null) {
            throw new Error('MobileDevices_data is null');
        }
        this.debugLog(`MobileDevices_data Result: ${JSON.stringify(this.MobileDevices_data)}`);
        await this.manageWriteJsonRespons(homeId, 'Stage_06_MobileDevicesData', this.MobileDevices_data);
        await this._safeTraverseJson(this.MobileDevices_data, `${homeId}.Mobile_Devices`, true, true, 0);
    }

    /**
     * @param {string} homeId
     */
    async manageZones(homeId) {
        try {
            if (outdated?.['manageZones']?.isOutdated) {
                outdated['manageZones'].lastUpdate = Date.now();
                this.zonesData = await this.getZones(homeId);
            }

            if (this.zonesData == null) {
                throw new Error('Zones_data is null or undefined');
            }

            const zones_data = structuredClone(this.zonesData);
            this.debugLog(`Zones_data Result: ${JSON.stringify(zones_data)}`);

            await this.manageWriteJsonRespons(homeId, 'Stage_08_ZonesData', zones_data);

            if (Array.isArray(zones_data)) {
                for (let j = 0; j < zones_data.length; j++) {
                    const zone = zones_data[j];
                    if (!zone || typeof zone !== 'object') {
                        continue;
                    }

                    const zoneId = zone.id;

                    for (const k of Object.keys(zone)) {
                        const sub = zone[k];
                        if (!sub || typeof sub !== 'object') {
                            continue;
                        }

                        for (const l of Object.keys(sub)) {
                            const item = sub[l];
                            if (!item || typeof item !== 'object') {
                                continue;
                            }

                            const deviceId = item.serialNo;
                            if (deviceId != undefined) {
                                this.debugLog(`DeviceID for offset found: ${JSON.stringify(deviceId)}`);
                                item.id = deviceId;

                                if (
                                    Array.isArray(item.duties) &&
                                    item.duties.includes('ZONE_LEADER') &&
                                    outdated?.['manageTemperatureOffset']?.isOutdated
                                ) {
                                    outdated['manageTemperatureOffset'].lastUpdate = Date.now();
                                    await this.manageTemperatureOffset(homeId, zoneId, deviceId);
                                }
                            }
                        }
                    }

                    if (zone.openWindowDetection && typeof zone.openWindowDetection === 'object') {
                        zone.openWindowDetection.openWindowDetectionEnabled = zone.openWindowDetection.enabled;
                        delete zone.openWindowDetection.enabled;
                    }
                }

                await this._safeTraverseJson(zones_data, `${homeId}.Rooms`, true, true, 0);

                for (let i = 0; i < zones_data.length; i++) {
                    const zoneId = zones_data[i]?.id;
                    if (zoneId == undefined) {
                        continue;
                    }
                    await this.manageZoneStates(homeId, zoneId);
                    await this.manageCapabilities(homeId, zoneId);
                    await this.manageAwayConfiguration(homeId, zoneId);
                    await this.manageTimeTables(homeId, zoneId);
                }
            }
        } catch (error) {
            this.log.error(`Error in manageZones for home ${homeId}: ${error?.stack || error?.message || error}`);
            throw error;
        }
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     */
    async manageZoneStates(homeId, zoneId) {
        try {
            const ZonesState_data = await this.getZoneState(homeId, zoneId);
            if (ZonesState_data == null || typeof ZonesState_data !== 'object') {
                throw new Error(`ZonesState_data is null or invalid for home ${homeId}, zone ${zoneId}`);
            }

            this.debugLog(`ZoneStates_data result for room '${zoneId}' is ${JSON.stringify(ZonesState_data)}`);

            if (!ZonesState_data.setting || typeof ZonesState_data.setting !== 'object') {
                ZonesState_data.setting = {};
            }

            if (ZonesState_data.setting.temperature == null) {
                ZonesState_data.setting.temperature = {
                    celsius: null,
                    fahrenheit: null,
                };
            }

            ZonesState_data.overlay = ZonesState_data.overlay == null ? {} : ZonesState_data.overlay;
            ZonesState_data.openWindow = ZonesState_data.openWindow == null ? {} : ZonesState_data.openWindow;
            ZonesState_data.preparation = ZonesState_data.preparation == null ? {} : ZonesState_data.preparation;
            ZonesState_data.nextScheduleChange = ZonesState_data.nextScheduleChange == null ? {} : ZonesState_data.nextScheduleChange;
            ZonesState_data.nextTimeBlock = ZonesState_data.nextTimeBlock == null ? {} : ZonesState_data.nextTimeBlock;

            await this.manageWriteJsonRespons(homeId, `Stage_09_ZoneStates_data_${zoneId}`, ZonesState_data);

            ZonesState_data.overlayClearZone = false;
            ZonesState_data.activateOpenWindow = false;

            await this._safeTraverseJson(ZonesState_data, `${homeId}.Rooms.${zoneId}`, true, true, 2);
        } catch (error) {
            this.log.error(`Error in manageZoneStates for home ${homeId}, zone ${zoneId}: ${error?.stack || error?.message || error}`);
            throw error;
        }
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     */
    async manageCapabilities(homeId, zoneId) {
        let capabilities_data;
        if (this.roomCapabilities[zoneId]) {
            capabilities_data = this.roomCapabilities[zoneId];
        } else {
            capabilities_data = await this.getCapabilities(homeId, zoneId);
        }
        if (capabilities_data == null) {
            throw new Error('capabilities_data is null');
        }
        this.roomCapabilities[zoneId] = capabilities_data;
        this.debugLog(`Capabilities_data result for room '${zoneId}' is ${JSON.stringify(capabilities_data)}`);
        await this.manageWriteJsonRespons(homeId, `Stage_09_Capabilities_data_${zoneId}`, capabilities_data);
        await this._safeTraverseJson(capabilities_data, `${homeId}.Rooms.${zoneId}.capabilities`, true, true, 2);
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     * @param {object} [timeTablesDataInput]
     */
    async manageTimeTables(homeId, zoneId, timeTablesDataInput = null) {
        let zoneTimeTables;
        if (timeTablesDataInput != null) {
            zoneTimeTables = structuredClone(timeTablesDataInput);
            this.timeTablesData[zoneId] = zoneTimeTables;
        } else {
            if (outdated['manageTimeTables'].isOutdated || !this.timeTablesData[zoneId]) {
                outdated['manageTimeTables'].lastUpdate = Date.now();
                this.timeTablesData[zoneId] = await this.getTimeTables(homeId, zoneId);
            }
            zoneTimeTables = structuredClone(this.timeTablesData[zoneId]);
        }
        if (zoneTimeTables == null || typeof zoneTimeTables !== 'object') {
            throw new Error('TimeTables_data is null');
        }
        if (zoneTimeTables.id != undefined) {
            zoneTimeTables.tt_id = zoneTimeTables.id;
            delete zoneTimeTables.id;
        }
        this.debugLog(`ZoneOverlay_data Result: ${JSON.stringify(zoneTimeTables)}`);
        await this.manageWriteJsonRespons(homeId, `Stage_13_TimeTables_${zoneId}`, zoneTimeTables);
        this.debugLog(`Timetable for room ${zoneId} is ${JSON.stringify(zoneTimeTables)}`);
        await this._safeTraverseJson(zoneTimeTables, `${homeId}.Rooms.${zoneId}.timeTables`, true, true, 2);
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     */
    async manageAwayConfiguration(homeId, zoneId) {
        if (outdated['manageAwayConfiguration'].isOutdated || !this.awayConfigurationData[zoneId]) {
            outdated['manageAwayConfiguration'].lastUpdate = Date.now();
            this.awayConfigurationData[zoneId] = await this.getAwayConfiguration(homeId, zoneId);
        }
        const awayConfig = this.awayConfigurationData[zoneId];
        if (awayConfig == null) {
            throw new Error('AwayConfiguration_data is null');
        }
        this.debugLog(`AwayConfiguration_data Result: ${JSON.stringify(awayConfig)}`);
        await this.manageWriteJsonRespons(homeId, `Stage_10_AwayConfiguration_${zoneId}`, awayConfig);
        await this._safeTraverseJson(awayConfig, `${homeId}.Rooms.${zoneId}.awayConfig`, true, true, 2);
    }

    /**
     * @param {string} homeId
     * @param {string} state_name
     * @param {any} value
     */
    async manageWriteJsonRespons(homeId, state_name, value) {
        try {
            if (this.log.level == 'debug' || this.log.level == 'silly') {
                this.debugLog(`JSON data written for ${state_name} with values: ${JSON.stringify(value)}`);
                this.debugLog(`HomeId ${homeId} name: ${state_name} value ${JSON.stringify(value)}`);

                await this.setObjectNotExistsAsync(`${homeId}._JSON_response`, {
                    type: 'device',
                    common: {
                        name: 'Plain JSON data from API',
                    },
                    native: {},
                });
                await this.create_state(`${homeId}._JSON_response.${state_name}`, state_name, JSON.stringify(value));
            }
        } catch (error) {
            this.log.error(`Issue at DoWriteJsonRespons(): '${error}'`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    /**
     * @param {string} homeId
     * @param {object} [homeStateData]
     */
    async manageHomeState(homeId, homeStateData = null) {
        if (homeStateData == null) {
            homeStateData = await this.getHomeState(homeId);
        }
        if (homeStateData == null) {
            throw new Error('homeState_data is null');
        }
        this.debugLog(`HomeState_data Result: ${JSON.stringify(homeStateData)}`);
        await this.manageWriteJsonRespons(homeId, 'Stage_11_HomeState', homeStateData);
        await this._safeTraverseJson(homeStateData, `${homeId}.Home.state`, true, true, 1);
    }

    //////////////////////////////////////////////////////////////////////
    /* MASTERSWITCH														*/
    //////////////////////////////////////////////////////////////////////
    /**
     * @param {string} masterSwitch
     */
    async setMasterSwitch(masterSwitch) {
        masterSwitch = masterSwitch.toUpperCase();
        if (masterSwitch != 'ON' && masterSwitch != 'OFF') {
            this.log.error(`Masterswitch value 'ON' or 'OFF' expected but received '${masterSwitch}'`);
            return;
        }
        try {
            const states = await this.getStatesAsync('*.Rooms.*.link.state');
            for (const idS in states) {
                let path = idS.split('.');
                let homeId = path[2];
                let zoneId = path[4];
                let powerPath = `${homeId}.Rooms.${zoneId}.setting.power`;
                let overlayClearZonePath = `${homeId}.Rooms.${zoneId}.overlayClearZone`;
                let typeSkillBasedAppPath = `${homeId}.Rooms.${zoneId}.overlay.termination.typeSkillBasedApp`;
                const settingType = await this.getStateAsync(`${homeId}.Rooms.${zoneId}.setting.type`);
                if (settingType && settingType.val == 'HEATING') {
                    if (masterSwitch == 'ON') {
                        await this.setState(overlayClearZonePath, true);
                    } else {
                        await this.setState(powerPath, 'OFF');
                        await this.setState(typeSkillBasedAppPath, 'MANUAL');
                    }
                    await this.sleep(800);
                }
            }
        } catch (error) {
            this.log.error(`Issue at getAllPowerSwitches(): ${error}`);
            if (error instanceof Error) {
                await this.errorHandling(error);
            }
        }
    }

    //////////////////////////////////////////////////////////////////////
    /* TOKEN MANAGEMENT													*/
    //////////////////////////////////////////////////////////////////////
    async refreshToken() {
        const id = `#${Math.floor(Math.random() * 1000)}#`;

        if (this.refreshTokenPromise) {
            this.debugLog(`RefreshT in progress, therefore I just wait until refresh is done... [${id}]`);
            return await this.refreshTokenPromise;
        }

        const rawExpiresAt = this.accessToken?.token?.expires_at;
        const expires_at = rawExpiresAt != undefined ? new Date(rawExpiresAt) : null;
        const isExpiringSoon =
            rawExpiresAt == undefined ||
            !expires_at ||
            Number.isNaN(expires_at.getTime()) ||
            expires_at.getTime() - Date.now() < TOKEN_EXPIRATION_WINDOW * 1000;

        this.shouldRefreshToken = isExpiringSoon;
        this.debugLog(`Need to refreshT is ${this.shouldRefreshToken} as expire time is ${expires_at}`);

        if (!this.shouldRefreshToken) {
            return this.accessToken;
        }

        this.refreshTokenInProgress = true;
        this.debugLog(`RefreshT started [${id}]`);

        const refreshTokenValue = this.accessToken?.token?.refresh_token;
        const uri = `/token?client_id=${encodeURIComponent(CLIENT_ID)}&grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshTokenValue)}`;
        this.log.debug(`Uri for refresh token is /token?client_id=${encodeURIComponent(CLIENT_ID)}&grant_type=refresh_token&refresh_token=***`);

        this.refreshTokenPromise = this._executeTokenRefresh(uri, id);

        try {
            return await this.refreshTokenPromise;
        } finally {
            this.refreshTokenInProgress = false;
            this.refreshTokenPromise = null;
        }
    }

    /**
     * @param {string} uri
     * @param {string} id
     */
    async _executeTokenRefresh(uri, id) {
        try {
            const responseRaw = await axiosInstanceToken.post(uri, null, { timeout: TOKEN_API_TIMEOUT });
            const result = await this.manageNewToken(responseRaw.data);
            this.shouldRefreshToken = false;
            this.debugLog(`RefreshT done [${id}]`);
            return result;
        } catch (error) {
            const responseData = error?.response?.data;
            if (responseData?.error) {
                this.log.error(`Refresh-Token error is: ${responseData.error}`);
                if (String(responseData.error).includes('invalid_grant')) {
                    this.log.warn('If this error happens again, re-create token in adapter settings by starting with step 1');
                }
            } else if (responseData) {
                this.log.error(`${error} with response ${JSON.stringify(responseData)}`);
            } else {
                this.log.error(`RefreshT failed: ${error?.message || error}`);
            }
            throw error;
        }
    }

    /**
     * @param {{ access_token: any; expires_in?: number; expires_at?: any; refresh_token?: any; }} responseData
     */
    async manageNewToken(responseData) {
        if (!responseData || !responseData.access_token) {
            throw new Error('Invalid token response received in manageNewToken');
        }

        this.log.debug(`Response data from refresh token is ${JSON.stringify(responseData)}`);
        this.debugLog('ManageT started');

        if (!this.accessToken) {
            this.accessToken = {};
        }
        if (!this.accessToken.token) {
            this.accessToken.token = {};
        }

        this.accessToken.token.access_token = responseData.access_token;

        if (typeof responseData.expires_in === 'number' && !Number.isNaN(responseData.expires_in)) {
            const expires_atMs = responseData.expires_in * 1000 + Date.now();
            this.accessToken.token.expires_at = new Date(expires_atMs);
        } else if (responseData.expires_at != undefined) {
            this.accessToken.token.expires_at = new Date(responseData.expires_at);
        }

        // Preserve existing refresh_token if the refresh response omits it
        if (responseData.refresh_token != undefined) {
            this.accessToken.token.refresh_token = responseData.refresh_token;
        }

        this.log.debug(`New accessT is ${JSON.stringify(this.accessToken)}`);
        await this.updateTokenSetForAdapter(this.accessToken);
        this.debugLog('ManageT done');

        return this.accessToken;
    }

    /**
     * @param {any} tokenSet
     */
    async updateTokenSetForAdapter(tokenSet) {
        try {
            const configObj = await this.getObjectAsync('_config');
            if (!configObj) {
                this.log.warn('Object "_config" not found before saving tokenSet; attempting extendObject anyway');
            }

            await this.extendObject('_config', {
                native: {
                    tokenSet,
                },
            });
        } catch (error) {
            this.log.error(`Failed to persist tokenSet to _config: ${error?.message || error}`);
            throw error;
        }
    }

    //////////////////////////////////////////////////////////////////////
    /* MISC																*/
    //////////////////////////////////////////////////////////////////////

    /**
     * @param {number} waitingTimeMin
     * @param {number} [waitingTimeMax]
     */
    async sleep(waitingTimeMin, waitingTimeMax = waitingTimeMin) {
        let ms = Math.round(Math.random() * (waitingTimeMax - waitingTimeMin) + waitingTimeMin);
        this.debugLog(`Waiting time is ${ms}ms`);
        await this._safeSleep(ms);
        return;
    }

    /**
     * Safely sleeps using a native timer (avoiding external promise cancellation races).
     *
     * @param {number} ms
     */
    async _safeSleep(ms) {
        await new Promise(resolve => this.setTimeout(resolve, ms));
    }

    /**
     * Safely calls jsonExplorer.setLastStartTime and catches async/cancellation rejections.
     */
    async _safeSetLastStartTime() {
        try {
            if (typeof jsonExplorer?.setLastStartTime !== 'function') {
                return;
            }
            const res = jsonExplorer.setLastStartTime();
            if (res && typeof res.then === 'function') {
                await res;
            }
        } catch (error) {
            const msg = error instanceof Error ? error.stack || error.message : String(error);
            if (msg.includes('onCancel handler was attached after the promise settled')) {
                this.debugLog(`Suppressed jsonExplorer promise race on setLastStartTime(): ${msg}`);
                return;
            }
            this.log.warn(`Issue during setLastStartTime(): ${msg}`);
        }
    }

    /**
     * @param {string} state
     * @param {string} name
     * @param {any} value
     */
    async create_state(state, name, value) {
        this.debugLog(`Create_state called for state '${state}' and name '${name}' with value '${value}'`);
        if (value === undefined || value === null || !state) {
            return;
        }

        const interval = Number(this.config?.standard) || Number(this.config?.intervall) || 60;
        const intervall_time = interval * 4;

        try {
            await this._safeStateSetCreate(state, name, value, intervall_time);
        } catch (error) {
            this.log.error(`Error in create_state for '${state}': ${error?.stack || error?.message || error}`);
        }
    }

    /**
     * Safely calls jsonExplorer.stateSetCreate and catches async/cancellation rejections.
     *
     * @param {string} stateId
     * @param {string} name
     * @param {any} value
     * @param {number} [expireTime]
     */
    async _safeStateSetCreate(stateId, name, value, expireTime) {
        try {
            if (typeof jsonExplorer?.stateSetCreate !== 'function') {
                return;
            }
            const res =
                expireTime !== undefined
                    ? jsonExplorer.stateSetCreate(stateId, name, value, expireTime)
                    : jsonExplorer.stateSetCreate(stateId, name, value);
            if (res && typeof res.then === 'function') {
                await res;
            }
        } catch (error) {
            const msg = error instanceof Error ? error.stack || error.message : String(error);
            if (msg.includes('onCancel handler was attached after the promise settled')) {
                this.debugLog(`Suppressed jsonExplorer promise race on stateSetCreate('${stateId}'): ${msg}`);
                return;
            }
            throw error;
        }
    }

    /**
     * Safely calls jsonExplorer.checkExpire so transient promise/cancellation issues do not crash the adapter.
     *
     * @param {string} pattern
     */
    async _safeCheckExpire(pattern) {
        try {
            if (typeof jsonExplorer?.checkExpire !== 'function') {
                return;
            }
            const res = jsonExplorer.checkExpire(pattern);
            if (res && typeof res.then === 'function') {
                await res;
            }
        } catch (error) {
            const msg = error instanceof Error ? error.stack || error.message : String(error);
            if (msg.includes('onCancel handler was attached after the promise settled')) {
                this.debugLog(`Suppressed jsonExplorer promise race on checkExpire('${pattern}'): ${msg}`);
                return;
            }
            this.log.warn(`Issue during checkExpire('${pattern}'): ${msg}`);
        }
    }

    /**
     * Safely calls jsonExplorer.traverseJson so transient promise/cancellation issues do not crash the adapter.
     *
     * @param {any} obj
     * @param {string} path
     * @param {boolean} [write]
     * @param {boolean} [deleteStates]
     * @param {number} [level]
     */
    async _safeTraverseJson(obj, path, write = true, deleteStates = true, level = 0) {
        try {
            if (typeof jsonExplorer?.traverseJson !== 'function') {
                return;
            }
            const res = jsonExplorer.traverseJson(obj, path, write, deleteStates, level);
            if (res && typeof res.then === 'function') {
                await res;
            }
        } catch (error) {
            const msg = error instanceof Error ? error.stack || error.message : String(error);
            if (msg.includes('onCancel handler was attached after the promise settled')) {
                this.debugLog(`Suppressed jsonExplorer promise race on traverseJson('${path}'): ${msg}`);
                return;
            }
            this.log.warn(`Issue during traverseJson('${path}'): ${msg}`);
        }
    }



    /**
     * @param {Error} errorObject
     */
    async errorHandling(errorObject) {
        try {
            if (errorObject instanceof Error == false) {
                return;
            }

            let message = errorObject.message ?? '';
            // @ts-expect-error status exists
            let status = parseInt(errorObject.status ?? 0);

            if (status == 401 || status == 403 || status == 429 || status == 504) {
                return;
            }
            if (
                message.includes('ECONNRESET') ||
                message.includes('socket hang up') ||
                message.includes('ETIMEDOUT') ||
                message.includes('EAI_AGAIN') ||
                message.includes('No internet connection detected')
            ) {
                return;
            }

            if (this.log.level != 'debug' && this.log.level != 'silly') {
                if (this.supportsFeature && this.supportsFeature('PLUGINS')) {
                    const sentryInstance = this.getPluginInstance('sentry');
                    const sentry = sentryInstance?.getSentryObject();
                    if (sentry) {
                        sentry.setTag('tadoX', this.isTadoX);
                        sentry.captureException(errorObject);
                    }
                }
            }
        } catch (error) {
            this.log.error(`${error} at errorHandling()`);
        }
    }

    /**
     * @param {string} message
     */
    async sendSentryWarn(message) {
        try {
            if (this.supportsFeature && this.supportsFeature('PLUGINS')) {
                const sentryInstance = this.getPluginInstance('sentry');
                const sentry = sentryInstance?.getSentryObject();
                sentry?.withScope(scope => {
                    scope.setLevel('warning');
                    sentry.setTag('tadoX', this.isTadoX);
                    sentry.captureMessage(message);
                });
            }
        } catch (error) {
            this.log.error(`${error} at sendSentryWarn()`);
        }
    }

    /**
     * @param {string} message
     */
    debugLog(message) {
        this.log.debug(message);
    }

    //////////////////////////////////////////////////////////////////////
    /* GET METHODS														*/
    //////////////////////////////////////////////////////////////////////
    async getMe() {
        return await this.api.apiCall('/api/v2/me');
    }

    // Read account information and all home related data
    /**
     * @param {string} homeId
     */
    async getHome(homeId) {
        return this.api.apiCall(`/api/v2/homes/${homeId}`);
    }

    // Get weather information for home location
    /**
     * @param {string} homeId
     */
    async getWeather(homeId) {
        return await this.api.apiCall(`/api/v2/homes/${homeId}/weather`);
    }

    /**
     * @param {string} homeId
     */
    async getMobileDevices(homeId) {
        return await this.api.apiCall(`/api/v2/homes/${homeId}/mobileDevices`);
    }

    /**
     * @param {string} homeId
     */
    async getZones(homeId) {
        return await this.api.apiCall(`/api/v2/homes/${homeId}/zones`);
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     */
    async getZoneState(homeId, zoneId) {
        return await this.api.apiCall(`/api/v2/homes/${homeId}/zones/${zoneId}/state`);
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     */
    async getCapabilities(homeId, zoneId) {
        return await this.api.apiCall(`/api/v2/homes/${homeId}/zones/${zoneId}/capabilities`);
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     */
    async getAwayConfiguration(homeId, zoneId) {
        return await this.api.apiCall(`/api/v2/homes/${homeId}/zones/${zoneId}/awayConfiguration`);
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     */
    async getTimeTables(homeId, zoneId) {
        return await this.api.apiCall(`/api/v2/homes/${homeId}/zones/${zoneId}/schedule/activeTimetable`);
    }

    /**
     * @param {string} deviceId
     */
    async getTemperatureOffset(deviceId) {
        return await this.api.apiCall(`/api/v2/devices/${deviceId}/temperatureOffset`);
    }

    /**
     * @param {string} homeId
     */
    async getHomeState(homeId) {
        return await this.api.apiCall(`/api/v2/homes/${homeId}/state`);
    }

    /**
     * @param {string} homeId
     */
    async getRoomsTadoX(homeId) {
        return this.api.apiCall(`${TADO_X_URL}/homes/${homeId}/rooms`);
    }

    /**
     * @param {string} homeId
     * @param {string} zoneId
     */
    async getroomsAndDevicesTadoX(homeId, zoneId) {
        return this.api.apiCall(`${TADO_X_URL}/homes/${homeId}/rooms/${zoneId}`);
    }

    /**
     * @param {string} homeId
     */
    async getRoomsAndDevicesTadoX(homeId) {
        return this.api.apiCall(`${TADO_X_URL}/homes/${homeId}/roomsAndDevices`);
    }
}

//////////////////////////////////////////////////////////////////////
/* HELPERS														    */
//////////////////////////////////////////////////////////////////////

/**
 * @param {string | number | boolean} valueToBoolean
 * @returns {boolean}
 */
function toBoolean(valueToBoolean) {
    return valueToBoolean === true || valueToBoolean === 'true';
}

/**
 * @param {ioBroker.State | null | undefined} state
 * @param {T} defaultValue
 * @param {(val: any) => T} [processFunc]
 * @returns {T}
 * @template T
 */
function getStateValue(state, defaultValue, processFunc) {
    const value = state?.val;
    if (value == null || value === '') {
        return defaultValue;
    }
    if (processFunc) {
        return processFunc(value);
    }
    // eslint-disable-next-line jsdoc/check-tag-names
    return /** @type {T} */ (value);
}

// @ts-expect-error parent is a valid property on module
if (module.parent) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<ioBroker.AdapterOptions>} [options]
     */
    module.exports = options => new Tado(options);
} else {
    // otherwise start the instance directly
    new Tado();
}
