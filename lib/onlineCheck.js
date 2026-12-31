const axios = require('axios');

const ONLINE_CHECK_URL = 'https://login.tado.com/';
const ONLINE_CHECK_TIMEOUT = 5000; //5s for the whole request, incl. DNS lookup and connection setup

/**
 * Checks if the Tado cloud can be reached. Any HTTP answer counts as online.
 * Never rejects: every transport error (DNS, connection refused or reset, timeout) means offline.
 *
 * @returns {Promise<boolean>} true if online, false if not
 */
async function isOnline() {
    try {
        await axios.head(ONLINE_CHECK_URL, {
            timeout: ONLINE_CHECK_TIMEOUT,
            signal: AbortSignal.timeout(ONLINE_CHECK_TIMEOUT),
            maxRedirects: 0,
            validateStatus: () => true,
        });
        return true;
    } catch {
        return false;
    }
}

module.exports = { isOnline };
