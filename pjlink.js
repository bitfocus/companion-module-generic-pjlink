/* eslint-disable no-useless-escape */
import { combineRgb, TCPHelper } from '@companion-module/base'
import { InstanceBase, InstanceStatus } from '@companion-module/base'
import crypto from 'crypto'
import { StringDecoder } from 'string_decoder'
import * as CONFIG from './choices.js'
import { UpgradeScripts } from './upgrades.js'
import { md5Auth, sha256Auth } from './auth.js'

export { UpgradeScripts }

function ar2obj(a) {
	return a.map((e, i) => ({ id: `${i}`, label: e }))
}

function stamp() {
	const d = new Date()
	return `${d.getMinutes()}:${d.getSeconds()}.${d.getMilliseconds()}`
}

function splitCmd(cmd) {
	return cmd.split(/[=\ ]/)[0]
}

// The projector replies within 2 s (spec 6, 'Response method'); allow some slack
const REPLY_TIMEOUT_MS = 5000
// Reconnect after this many replies in a row go missing
const MAX_MISSED_REPLIES = 2
// The projector closes the connection 30 s after its last reply (spec 5.4)
const IDLE_DISCONNECT_MS = 25000

function genericInputLabel(num) {
	return `${CONFIG.INPUT_CLASS[num?.[0]] ?? 'Input'} ${num?.[1]} (${num})`
}

// IRES/RRES reply '<h>x<v>', or '-' for no signal and '*' for an unknown signal (spec 4.18, 4.19)
function parseResolution(resp) {
	if (resp == '-') return ['No signal', 'No signal']
	if (resp == '*') return ['Unknown', 'Unknown']
	const res = resp.split('x')
	return [res[0], res[1] ?? '']
}

export default class PJInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
	}

	async init(config) {
		this.startup(config)
	}

	async configUpdated(config) {
		// stop everything and reset
		this.destroy(true)
		this.startup(config)
	}

	// When module gets deleted
	async destroy(restart) {
		if (this.socket !== undefined) {
			this.socket.destroy()
			delete this.socket
		}

		if (this.poll_interval !== undefined) {
			clearInterval(this.poll_interval)
			delete this.poll_interval
		}

		if (this.restartTimer !== undefined) {
			clearInterval(this.restartTimer)
			delete this.restartTimer
		}

		if (this.housekeepingTimer !== undefined) {
			clearInterval(this.housekeepingTimer)
			delete this.housekeepingTimer
		}

		if (!restart) {
			this.log('debug', `Destroy ${this.id}`)
		}
	}

	startup(config) {
		this.config = config

		this.DebugLevel = process.env.DEVELOPER || this.config.debug ? 2 : 0

		this.projector = {}
		this.projector.lamps = []

		for (let i = 1; i <= 8; i++) {
			this.projector.lamps.push({
				lamp: i,
				hours: '',
				on: 'off',
			})
		}
		// Laser projectors return an error when asking
		// for lamp hours
		this.projector.isLaser = false
		this.badPassword = false
		// passwordAccepted: the projector has answered a command sent with our digest.
		// authFailures: PJLINK ERRA replies in a row; authErrorLogged: logged for this run.
		this.passwordAccepted = false
		this.authFailures = 0
		this.authErrorLogged = false
		this.projector.freezeState = '0'
		this.projector.muteState = '00'
		this.projector.powerState = '0'

		this.projector.inputNames = CONFIG.INPUTS
		this.projector.inputNum = 0
		this.needInputs = true

		this.commands = []
		this.inFlight = null
		// commands the projector answered with ERR1 (not supported)
		this.unsupported = new Set()
		// Authenticate with MD5 first: class 1 and class 2 projectors accept it. Ask for
		// PJLink 2.10 SHA256 (spec 5.1) only once CLSS says the projector is class 2, since
		// some class 1 devices, JBMIA's PJLinkTEST4CNT among them, stop answering anyone
		// after a 'PJLINK 2' query. sha256Refused remembers a projector that can't do it.
		this.authMode = 'md5'
		this.sha256Refused = false
		this.authRequired = false
		this.authStage = 'greeting'

		this.init_variables()
		this.updateDynamicContent() // Update all dynamic content
		this.init_tcp()

		this.housekeepingTimer = setInterval(this.housekeeping.bind(this), 250)
	}

	/**
	 * Handle a 'PJLINK ...' line: the greeting after connecting, the reply to 'PJLINK 2',
	 * or 'PJLINK ERRA' (spec 5.1, 5.2)
	 */
	async check_auth(data) {
		const line = data.toUpperCase()
		let code

		if ('PJLINK ERRA' == line) {
			if (this.authStage === 'security') {
				// an older projector answering the 'PJLINK 2' query with an error
				this.fallbackToMd5('the projector rejected the PJLINK 2 security query')
				return
			}
			if (this.authMode === 'sha256') {
				// SHA256 is only tried after the password worked with MD5
				this.fallbackToMd5('the projector rejected the SHA256 digest')
				return
			}
			// A password that worked before may fail once if the projector reset its own
			// digest: try again after 1 s. Otherwise it is wrong: report it and wait 15 s.
			this.authFailures++
			let restart = 15000
			if (this.passwordAccepted && this.authFailures == 1) {
				this.log('debug', 'Password not accepted, trying again')
				restart = 1000
			} else {
				if (!this.authErrorLogged) {
					this.log('error', 'Authentication error. Password not accepted by projector')
					this.authErrorLogged = true
				}
				this.updateStatus(InstanceStatus.AuthenticationFailure, 'Authentication error')
				this.lastStatus = InstanceStatus.AuthenticationFailure + ';Auth'
			}
			this.passwordAccepted = false
			this.commands.length = 0
			this.inFlight = null
			this.pjConnected = false
			this.badPassword = true
			this.authOK = false
			this.authStage = 'greeting'
			this.passwordstring = ''
			if (this.socket) {
				this.socket.destroy()
			}
			delete this.socket
			this.restartSocket(restart)
			return
		}

		if (this.authStage === 'security') {
			// reply to 'PJLINK 2': 'PJLINK 2 <32 hex digits>' (5.1 step 4)
			if ((code = data.match(/^PJLINK 2 ([0-9a-f]{32})$/i))) {
				const projectorRandom = Buffer.from(code[1], 'hex')
				const controllerRandom = crypto.randomBytes(16)
				const xored = Buffer.alloc(16)
				for (let i = 0; i < 16; i++) {
					xored[i] = projectorRandom[i] ^ controllerRandom[i]
				}
				this.passwordstring = sha256Auth(controllerRandom.toString('hex'), xored.toString('hex'), this.password())
				this.log('debug', 'Projector supports SHA256 authentication')
				this.authenticated()
			} else {
				this.fallbackToMd5(`unexpected reply to the PJLINK 2 security query: ${data}`)
			}
			return
		}

		if ('PJLINK 0' == line) {
			this.log('debug', 'Projector does not need password')
			this.authRequired = false
			this.passwordstring = ''
			this.authenticated()
		} else if ((code = data.match(/^PJLINK 1 (\S+)/i))) {
			this.authRequired = true
			if (this.authMode === 'md5') {
				this.passwordstring = md5Auth(code[1], this.password())
				this.authenticated()
			} else {
				// PJLink 2.10: ask whether the projector supports SHA256 (5.1 step 3)
				this.authStage = 'security'
				this.awaitingSince = Date.now()
				try {
					await this.socket?.sendAsync('PJLINK 2\r')
				} catch (error) {
					this.fallbackToMd5(`could not send the PJLINK 2 security query: ${error.message}`)
				}
			}
		}
	}

	password() {
		return this.config.password ?? ''
	}

	/**
	 * The projector does not support the PJLink 2.10 security query. Per spec 5.1 step 5,
	 * end the session and connect again with the older MD5 procedure.
	 */
	fallbackToMd5(reason) {
		this.log('info', `Using MD5 authentication: ${reason}`)
		this.authMode = 'md5'
		this.sha256Refused = true
		this.init_tcp()
	}

	authenticated() {
		this.authStage = 'ready'
		this.awaitingSince = null
		this.authOK = true
		this.badPassword = false
		// with a password, wait for the projector to accept it (see handleLine)
		if (!this.authRequired && this.lastStatus != InstanceStatus.Ok + ';Auth') {
			this.updateStatus(InstanceStatus.Ok, 'Auth OK')
			this.lastStatus = InstanceStatus.Ok + ';Auth'
		}

		//Query Projector Class
		this.sendCmd('%1CLSS ?')
		if (this.poll_interval) {
			clearInterval(this.poll_interval)
			delete this.poll_interval
		}
		this.poll()
		this.pollTime = this.config.pollTime ? this.config.pollTime * 1000 : 10000
		this.poll_interval = setInterval(this.poll.bind(this), 50) //ms for poll
	}

	restartSocket(waitTime = 5000) {
		if (this.restartTimer) {
			clearInterval(this.restartTimer)
			delete this.restartTimer
		}

		this.restartTimer = setInterval(() => {
			// don't restart if connected
			if (this.socket === undefined || !this.socket.isConnected) {
				this.updateStatus(InstanceStatus.ConnectionFailure, 'Retrying connection')
				this.init_tcp()
			}
		}, waitTime)
	}

	/**
	 * Close the socket without reporting an error, e.g. when idle.
	 */
	closeSocket() {
		if (this.socket !== undefined) {
			this.socket.destroy()
			delete this.socket
		}
		this.pjConnected = false
		this.authOK = false
		this.authStage = 'greeting'
		this.inFlight = null
		this.awaitingSince = null
	}

	init_tcp() {
		let receivebuffer = ''
		// Names from the projector are UTF-8 (4.10, 4.17): decode across chunk boundaries
		const decoder = new StringDecoder('utf8')
		this.passwordstring = ''

		if (this.poll_interval) {
			clearInterval(this.poll_interval)
			delete this.poll_interval
		}

		this.closeSocket()
		this.commands = []
		this.missedReplies = 0

		if (this.config.host) {
			const port = this.config.port || 4352

			this.socket = new TCPHelper(this.config.host, port)

			this.socket.on('error', (err) => {
				if (err.code == 'EPIPE') {
					// not really connected, yet
					return
				}
				if (this.authStage === 'security') {
					// session dropped while asking about SHA256 support
					this.authMode = 'md5'
					this.sha256Refused = true
				}
				if (this.lastStatus != InstanceStatus.ConnectionFailure + ';' + err.name) {
					this.updateStatus(InstanceStatus.ConnectionFailure, 'Network ' + err.message)
					this.lastStatus = InstanceStatus.ConnectionFailure + ';' + err.name
					this.log('error', 'Network ' + err.message)
				}
				this.closeSocket()
				this.commands = []
				this.restartSocket()
			})

			this.socket.on('connect', () => {
				receivebuffer = ''
				this.connect_time = Date.now()

				if (this.lastStatus != InstanceStatus.Connecting) {
					this.updateStatus(InstanceStatus.Connecting, 'Authorizing')
					this.log('info', 'Authorizing')
					this.lastStatus = InstanceStatus.Connecting
				}
				this.pjConnected = true
				if (this.restartTimer !== undefined) {
					clearInterval(this.restartTimer)
					delete this.restartTimer
				}
				this.authOK = false
				this.authStage = 'greeting'
				this.awaitingSince = Date.now() // the projector should send its PJLINK greeting
				this.inFlight = null
				this.lastQuery = null
			})

			this.socket.on('end', () => {
				if (this.authStage === 'security') {
					// session dropped while asking about SHA256 support
					this.authMode = 'md5'
					this.sha256Refused = true
				}
				if (this.lastStatus != InstanceStatus.Disconnected + ';Disc') {
					this.log('error', 'Projector Disconnected')
					this.updateStatus(InstanceStatus.Disconnected, 'Disconnected')
					this.lastStatus = InstanceStatus.Disconnected + ';Disc'
				}
				this.closeSocket()
				this.log('debug', 'Disconnected')
				this.restartSocket()
			})

			this.socket.on('data', (chunk) => {
				// separate buffered stream into lines with responses
				let i = 0,
					line = '',
					offset = 0
				receivebuffer += decoder.write(chunk)

				// Remove any null characters the projector returns as they break the command matching
				// thanks Peter Newman for discovering this
				receivebuffer = receivebuffer.replaceAll('\0', '')

				while ((i = receivebuffer.indexOf('\r', offset)) !== -1) {
					line = receivebuffer.slice(offset, i)
					offset = i + 1
					this.handleLine(line.toString())
				}
				receivebuffer = receivebuffer.slice(offset)
			})

			// TCPHelper connects by itself once these handlers are installed. Calling connect()
			// here as well made it connect a second time, which fails with EISCONN when the
			// first connection is already up.
		}
	}

	async handleLine(data) {
		let args

		this.connect_time = Date.now()

		if (this.DebugLevel > 1) {
			this.log('debug', `PJLINK: < ${stamp()} ${data}`)
		}

		// auth password setup
		if (data.match(/^PJLINK/i)) {
			await this.check_auth(data)
			return
		}

		if (this.authStage === 'security') {
			// anything but 'PJLINK 2 <random>' means no SHA256 support
			this.fallbackToMd5(`unexpected reply to the PJLINK 2 security query: ${data}`)
			return
		}

		if (this.authRequired && !this.passwordAccepted) {
			// any reply but PJLINK ERRA means the projector accepted the digest (5.2)
			this.passwordAccepted = true
			this.authFailures = 0
			this.authErrorLogged = false
			if (this.lastStatus != InstanceStatus.Ok + ';Auth') {
				this.updateStatus(InstanceStatus.Ok, 'Auth OK')
				this.lastStatus = InstanceStatus.Ok + ';Auth'
			}
		}

		if ((args = data.match(/^(%\d\w{4})=ERR([1-4])$/i))) {
			this.handleError(args[1].toUpperCase(), args[2])
		} else {
			let cmd = data.slice(0, 6).toUpperCase()
			let resp = data.slice(7) // leave case alone for labels
			// PJ returns 'OK' when command is accepted
			// we need the status response
			if ('OK' != resp) {
				await this.handleResponse(cmd, resp)
			}
		}

		// One command at a time: the next one goes out once this reply is in (5.3)
		const key = splitCmd(data).toUpperCase()
		if (this.inFlight) {
			if (this.inFlight.key == key) {
				this.inFlight = null
				this.missedReplies = 0
			} else {
				this.log('debug', `Response mismatch, expected ${this.inFlight.key}, got ${key}`)
			}
		}
		this.pumpQueue()
	}

	handleError(cmd, err) {
		let errorText = 'Unknown error'
		let newState = 'warn'
		let newStatus = InstanceStatus.UnknownWarning

		// INNM names one input: when the projector has no name for it, use a generic one
		if (cmd == '%2INNM') {
			const num = this.inFlightInput()
			this.setInputName(num, genericInputLabel(num))
			this.log('debug', `PJLINK ERROR: no name for input ${num} (ERR${err})`)
			return
		}

		switch (err) {
			case '1':
				if (cmd == '%1LAMP') {
					errorText = 'Projector reports no lamp, disabling lamp check for Laser'
					this.projector.isLaser = true
				} else {
					// ERR1 is 'undefined command', and for FILT, SVOL and FREZ also 'not supported'
					// (2.3, 2.4, 4.20, 4.23, 4.25). Stop asking for it, but keep the projector's class.
					errorText = 'Projector does not support ' + cmd
					this.unsupported.add(cmd)
					newState = 'info'
					newStatus = null
				}
				break
			case '2':
				errorText = 'Projector reported ' + cmd
				if (cmd.slice(2) == 'INPT') {
					errorText += ': No such input'
				} else {
					errorText += ': Out of parameter'
				}
				break
			case '3':
				// 'Unavailable time': standby, warming up, switching input (2.4, 6). Not a fault.
				this.log('debug', `PJLINK: ${cmd} unavailable right now (ERR3)`)
				return
			case '4':
				errorText = 'Projector/Display failure'
				newState = 'error'
				newStatus = InstanceStatus.UnknownError
				break
		}
		if (newStatus === null) {
			this.log(newState, errorText)
		} else if (this.lastStatus != newStatus + ';' + err) {
			this.log(newState, errorText)
			this.updateStatus(newStatus, errorText)
			this.lastStatus = newStatus + ';' + err
		}
		this.log('debug', `PJLINK ERROR: ${errorText}`)
	}

	async handleResponse(cmd, resp) {
		let res
		switch (cmd) {
			case '%1CLSS':
				this.projector.class = resp
				this.setVariableValues({ projectorClass: resp })
				if (resp === '2' && this.authRequired && this.authMode === 'md5' && !this.sha256Refused) {
					// a class 2 projector may support PJLink 2.10 SHA256: ask on a new connection
					this.log('info', 'Class 2 projector: connecting again to try SHA256 authentication')
					this.authMode = 'sha256'
					this.init_tcp()
					break
				}
				await this.getProjectorDetails()
				break
			case '%1NAME':
				this.projector.name = resp
				this.setVariableValues({ projectorName: resp })
				break
			case '%1INF1':
				this.projector.make = resp
				this.setVariableValues({ projectorMake: resp })
				break
			case '%1INF2':
				this.projector.model = resp
				this.setVariableValues({ projectorModel: resp })
				break
			case '%1INFO':
				this.projector.other = resp
				this.setVariableValues({ projectorOther: resp })
				break
			case '%2RLMP':
				this.projector.lampReplacement = resp
				this.setVariableValues({ lampReplacement: resp })
				break
			case '%2RFIL':
				this.projector.filterReplacement = resp
				this.setVariableValues({ filterReplacement: resp })
				break
			case '%1INST': {
				this.projector.availInputs = resp.split(' ')
				// class 1 does not report names
				// so re-build a generic input list for this PJ
				let classCount = {}
				this.projector.inputNames.length = 0
				for (let p of this.projector.availInputs) {
					let classNum = p[0]
					let inClass = CONFIG.INPUT_CLASS[classNum]
					classCount[classNum] = (classCount[classNum] ?? 0) + 1
					this.projector.inputNames.push({
						id: p,
						label: `${inClass}-${classCount[classNum]} (${p})`,
					})
				}
				this.needInputs = false
				// got full list of input names from PJ, update dynamic content
				this.updateDynamicContent() // Update all dynamic content
				break
			}
			case '%2INST':
				this.needInputs = false
				this.projector.availInputs = resp.split(' ')
				// get input names from PJ
				this.getInputName(this.projector.availInputs)
				break
			case '%2INNM':
				// the reply does not repeat the input number: take it from the query (4.17)
				this.setInputName(this.inFlightInput(), `${resp} (${this.inFlightInput()})`)
				break
			case '%1POWR': {
				let powerTransition = this.projector.powerState + resp
				this.projector.powerState = resp
				this.setVariableValues({ powerState: CONFIG.POWER_STATE[resp] })
				this.checkFeedbacks('powerState')
				// reset warning (if any)
				if (resp == '1' && this.lastStatus != InstanceStatus.Ok + ';Auth') {
					this.updateStatus(InstanceStatus.Ok, 'Auth OK')
					this.lastStatus = InstanceStatus.Ok + ';Auth'
					this.badPassword = false
				} else if (resp == '0' && this.lastStatus != InstanceStatus.Ok + ';Off') {
					this.updateStatus(InstanceStatus.Ok, 'PJ Standby')
					this.lastStatus = InstanceStatus.Ok + ';Off'
				} else if (resp == '2' && this.lastStatus != InstanceStatus.Ok + ';Cool') {
					this.updateStatus(InstanceStatus.Ok, 'PJ Cooling')
					this.lastStatus = InstanceStatus.Ok + ';Cool'
				} else if (resp == '3' && this.lastStatus != InstanceStatus.Ok + ';Warm') {
					this.updateStatus(InstanceStatus.Ok, 'PJ Warmup')
					this.lastStatus = InstanceStatus.Ok + ';Warm'
				}
				// PJ went from off/warm to powered on, initial Query Mute Status and input
				if (['01', '31'].includes(powerTransition)) {
					this.sendCmd('%1AVMT ?')
					this.sendCmd(`%${this.inputClass()}INPT ?`)
				}
				break
			}
			case '%1INPT':
			case '%2INPT': {
				const known = this.projector.inputNames.find((o) => o.id == resp)
				// a known input whose name is still being fetched has no label yet
				let iName = known?.label ?? genericInputLabel(resp)
				if (!known) {
					this.projector.inputNames.push({ id: resp, label: iName })
				}
				if (resp != this.projector.inputNum) {
					this.projector.inputNum = resp
					this.setVariableValues({ projectorInput: iName })
					this.checkFeedbacks('projectorInput')
					// only check input res when input changes
					if (this.projector.class === '2' && !this.unsupported.has('%2IRES')) {
						this.sendCmd('%2IRES ?')
					}
				}
				break
			}
			case '%1LAMP': {
				let stat = resp.split(' ')
				for (let i = 0; i < stat.length; i += 2) {
					let thisLamp = Math.floor(i / 2)
					let lampHours = stat[i]
					let onState = stat[i + 1] == '1' ? 'On' : 'Off'
					this.projector.lamps[thisLamp] = { lamp: thisLamp + 1, hours: lampHours, on: onState }
					this.setVariableValues({
						[`lamp${thisLamp + 1}Hrs`]: lampHours,
						[`lamp${thisLamp + 1}On`]: onState,
					})
				}
				// fill table for unused lamps
				for (let i = stat.length; i < 16; i += 2) {
					let thisLamp = Math.floor(i / 2)
					this.projector.lamps[thisLamp] = { lamp: thisLamp + 1, hours: 0, on: 'Off' }
					this.setVariableValues({
						[`lamp${thisLamp + 1}Hrs`]: '',
						[`lamp${thisLamp + 1}On`]: 'N/A',
					})
				}
				this.checkFeedbacks('lampHour', 'lampState')
				break
			}
			case '%2IRES':
				res = parseResolution(resp)
				this.projector.inputHorzRes = res[0]
				this.projector.inputVertRes = res[1]
				this.setVariableValues({
					inputHorzRes: res[0],
					inputVertRes: res[1],
				})
				break
			case '%2RRES':
				res = parseResolution(resp)
				this.projector.recHorzRes = res[0]
				this.projector.recVertRes = res[1]
				this.setVariableValues({
					recHorzRes: res[0],
					recVertRes: res[1],
				})
				break
			case '%1ERST': {
				const errs = resp.split('')
				this.projector.errorFan = errs[0]
				this.projector.errorLamp = errs[1]
				this.projector.errorTemp = errs[2]
				this.projector.errorCover = errs[3]
				this.projector.errorFilter = errs[4]
				this.projector.errorOther = errs[5]
				this.setVariableValues({
					errorFan: CONFIG.ERROR_STATE[errs[0]],
					errorLamp: CONFIG.ERROR_STATE[errs[1]],
					errorTemp: CONFIG.ERROR_STATE[errs[2]],
					errorCover: CONFIG.ERROR_STATE[errs[3]],
					errorFilter: CONFIG.ERROR_STATE[errs[4]],
					errorOther: CONFIG.ERROR_STATE[errs[5]],
				})
				this.checkFeedbacks('errors')
				break
			}
			case '%1AVMT': {
				this.projector.muteState = resp
				let tmp = CONFIG.MUTE_ITEM[resp[0]]
				tmp = tmp + ' ' + CONFIG.ON_OFF_STATE[resp[1]]
				this.setVariableValues({ muteState: tmp })
				this.checkFeedbacks('muteState')
				break
			}
			case '%2FREZ':
				this.projector.freezeState = resp
				this.setVariableValues({ freezeState: CONFIG.ON_OFF_STATE[resp] })
				this.checkFeedbacks('freezeState')
				break
			case '%2SNUM':
				this.projector.serialNumber = resp
				this.setVariableValues({ serialNumber: resp })
				break
			case '%2SVER':
				this.projector.softwareVer = resp
				this.setVariableValues({ softwareVer: resp })
				break
			case '%2FILT':
				this.projector.filterUsageTime = resp
				this.setVariableValues({ filterUsageTime: resp })
				break
		}
	}

	/**
	 * Every 250 ms: time out a missing reply or greeting, and close an idle connection.
	 */
	housekeeping() {
		const now = Date.now()
		if (this.socket === undefined || !this.pjConnected) {
			return
		}

		if (this.authStage !== 'ready' && this.awaitingSince && now - this.awaitingSince > REPLY_TIMEOUT_MS) {
			if (this.authStage === 'security') {
				this.fallbackToMd5('no reply to the PJLINK 2 security query')
			} else {
				this.reconnect('No PJLINK greeting from the projector')
			}
			return
		}

		if (this.inFlight && now - this.inFlight.sentAt > REPLY_TIMEOUT_MS) {
			// The projector replies within 2 s (6), and not at all to a malformed command.
			// Give up on this one; if replies keep missing, the connection is dead.
			this.missedReplies += 1
			this.log('debug', `No reply to ${this.inFlight.cmd}`)
			this.inFlight = null
			if (this.missedReplies >= MAX_MISSED_REPLIES) {
				this.reconnect('No response from the projector')
				return
			}
			this.pumpQueue()
			return
		}

		// The projector drops the connection 30 s after its last reply (5.4, 6).
		// Close it first when there is nothing to send.
		if (!this.inFlight && this.commands.length == 0 && now - this.connect_time > IDLE_DISCONNECT_MS) {
			this.closeSocket()
			this.log('debug', 'disconnecting while idle, before the projector times out')
		}
	}

	reconnect(reason) {
		this.log('warn', `${reason}, reconnecting`)
		this.updateStatus(InstanceStatus.ConnectionFailure, `${reason}, reconnecting`)
		this.lastStatus = InstanceStatus.ConnectionFailure + ';Timeout'
		this.init_tcp()
	}

	/**
	 * Send the next queued command, if none is waiting for its reply.
	 */
	async pumpQueue() {
		if (this.inFlight || this.commands.length == 0) {
			return
		}
		if (this.socket === undefined || !this.socket.isConnected || this.authStage !== 'ready') {
			return
		}
		const cmd = this.commands.shift()
		this.inFlight = { cmd, key: splitCmd(cmd).toUpperCase(), sentAt: Date.now() }
		this.connect_time = Date.now()
		if (this.DebugLevel >= 1) {
			this.log('debug', `PJLINK: >> ${stamp()} ${cmd}`)
		}
		try {
			if (!(await this.socket.sendAsync(this.passwordstring + cmd + '\r'))) {
				// not connected after all: keep it for the next connection
				this.inFlight = null
				this.commands.unshift(cmd)
			} else {
				// Send the digest only with the first command on a connection. Later commands
				// may omit it (5.3), and some projectors, including JBMIA's PJLinkTEST4CNT,
				// accept it only once and answer a repeated digest with a bare CR.
				this.passwordstring = ''
			}
		} catch (error) {
			this.log('debug', `Could not send ${cmd}: ${error.message}`)
			this.inFlight = null
			this.commands.unshift(cmd)
		}
	}

	sendCmd(cmd) {
		if (this.badPassword || this.socket === undefined) {
			return
		}
		if (this.DebugLevel >= 2 && this.commands.length > 0) {
			this.log('debug', `this.commands is ${this.commands}`)
		}
		if (!this.commands.includes(cmd) && this.inFlight?.cmd !== cmd) {
			this.commands.push(cmd)
		}
		this.pumpQueue()
	}

	/**
	 * The class to use for INPT and INST: 2 on a class 2 projector, unless it refused the class 2 command
	 */
	inputClass() {
		return this.projector.class === '2' && !this.unsupported.has('%2INPT') ? '2' : '1'
	}

	/**
	 * The input number of the INNM query waiting for its reply
	 */
	inFlightInput() {
		return this.inFlight?.cmd.match(/^%2INNM \?(\w+)/i)?.[1]
	}

	setInputName(num, label) {
		const input = this.projector.inputNames.find((o) => o.id == num && o.label === null)
		if (!input) {
			return
		}
		input.label = label
		this.haveNames += 1
		// got full list of input names from PJ, update dynamic content
		if (this.projector.inputNames.every((o) => o.label !== null)) {
			this.updateDynamicContent() // Update all dynamic content
		}
	}

	// Return config fields for web config
	getConfigFields() {
		const REGEX_IP_OR_HOST =
			'/^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?).){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$' +
			'|^(([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]).)+([A-Za-z]|[A-Za-z][A-Za-z0-9-]*[A-Za-z0-9])$/'
		return [
			{
				type: 'textinput',
				id: 'host',
				label: 'Target Host/IP',
				width: 6,
				regex: REGEX_IP_OR_HOST,
			},
			{
				type: 'textinput',
				id: 'password',
				label: 'PJLink password (empty for none)',
				tooltip: 'Up to 32 letters and digits',
				width: 6,
			},
			{
				type: 'number',
				id: 'pollTime',
				label: 'Enter polling time in seconds',
				default: 5,
				min: 1,
				max: 3600,
			},
			{
				type: 'checkbox',
				id: 'debug',
				label: 'Enable extra debugging information',
				default: false,
			},
		]
	}

	/**
	 * Update dynamic content
	 *
	 * @since 2.6.0
	 */
	updateDynamicContent() {
		this.init_feedbacks() // rebuild feedbacks
		this.buildActions() // reload actions
		this.buildPresets() // export presets
		this.init_variables(true) // add input names
	}

	/**
	 * Setup actions for this module
	 *
	 * @since 2.0.0
	 */
	buildActions() {
		let actions = {
			powerState: {
				name: 'Change Projector Power State',
				options: [
					{
						type: 'dropdown',
						label: 'Select Power State',
						id: 'opt',
						default: '1',
						choices: ar2obj(CONFIG.ON_OFF_TOGGLE),
					},
				],
			},
			muteState: {
				name: 'Change Projector Mute State ',
				options: [
					{
						type: 'dropdown',
						label: 'Select Mute',
						id: 'item',
						default: '3',
						choices: ar2obj(CONFIG.MUTE_ITEM).filter((c) => c.id != '0'),
					},
					{
						type: 'dropdown',
						label: 'Select State',
						id: 'opt',
						default: '0',
						choices: ar2obj(CONFIG.ON_OFF_TOGGLE),
					},
				],
			},
			freezeState: {
				name: 'Change Projector Freeze State (Class 2 only)',
				options: [
					{
						type: 'dropdown',
						label: 'Select Freeze State',
						id: 'opt',
						default: '0',
						choices: ar2obj(CONFIG.ON_OFF_TOGGLE),
					},
				],
			},
			inputToggle: {
				name: 'Switch Projector Input',
				options: [
					{
						type: 'dropdown',
						label: 'Select input',
						id: 'inputNum',
						default: this.projector.inputNames[0]?.id ?? '31',
						choices: this.projector.inputNames,
					},
				],
			},
			volumeUp: {
				name: 'Speaker Volume - Increase by 1 (Class 2 only)',
				options: [],
			},
			volumeDown: {
				name: 'Speaker Volume - Decrease by 1 (Class 2 only)',
				options: [],
			},
		}
		for (let cmd in actions) {
			actions[cmd].callback = async (action, context) => {
				this.doAction(action)
			}
		}
		this.setActionDefinitions(actions)
	}

	/**
	 * Setup presets for this module
	 *
	 * @since 2.6.0
	 */
	buildPresets() {
		const colorWhite = combineRgb(255, 255, 255) // White
		const colorBlack = combineRgb(0, 0, 0) // Black
		const colorYellow = combineRgb(255, 255, 0) // Yellow

		const foregroundColorDefault = colorWhite
		const foregroundColorAlternative = colorBlack
		const backgroundColorDefault = colorBlack
		const backgroundColorAlternative = colorYellow

		const presets = {}
		const inputPresetIds = []
		const mutePresetIds = []

		for (const input of this.projector.inputNames.sort(function (a, b) {
			return a.label.localeCompare(b.label)
		})) {
			inputPresetIds.push(`input_${input.id}`)
			presets[`input_${input.id}`] = {
				name: `Input ${input.label}`,
				type: 'simple',
				style: {
					text: `${input.label}`,
					color: foregroundColorDefault,
					bgcolor: backgroundColorDefault,
				},
				feedbacks: [
					{
						feedbackId: 'projectorInput',
						style: {
							color: foregroundColorAlternative,
							bgcolor: backgroundColorAlternative,
						},
						options: { inputNum: input.id },
					},
				],
				steps: [
					{
						down: [
							{
								actionId: 'inputToggle',
								options: { inputNum: input.id },
							},
						],
						up: [],
					},
				],
			}
		}

		for (const mute of ar2obj(CONFIG.MUTE_ITEM)) {
			mutePresetIds.push(`mute_${mute.id}`)
			presets[`mute_${mute.id}`] = {
				name: `${mute.label}`,
				type: 'simple',
				style: {
					text: `${mute.label}`,
					color: foregroundColorDefault,
					bgcolor: backgroundColorDefault,
				},
				feedbacks: [
					{
						feedbackId: 'muteState',
						style: {
							color: foregroundColorAlternative,
							bgcolor: backgroundColorAlternative,
						},
						options: { item: mute.id, opt: 1 },
					},
				],
				steps: [
					{
						down: [
							{
								actionId: 'muteState',
								// AVMT has no 'not muted' item: unmute audio and video (30) instead (spec 4.5)
								options: mute.id == '0' ? { item: '3', opt: '0' } : { item: mute.id, opt: '1' },
							},
						],
						up: [],
					},
				],
			}
		}
		const structure = [
			{ id: 'inputs', name: 'Inputs', definitions: inputPresetIds },
			{ id: 'av_mute', name: 'A/V Mute', definitions: mutePresetIds },
		]
		this.setPresetDefinitions(structure, presets)
	}

	doAction(action) {
		let opt = action.options
		let cmd = null

		function setToggle(curVal, opt) {
			return 2 == parseInt(opt) ? 1 - parseInt(curVal) : parseInt(opt)
		}

		switch (action.actionId) {
			case 'powerState':
				// don't send if warming/cooling
				if ('01'.includes(this.projector.powerState)) {
					cmd = '%1POWR ' + setToggle(this.projector.powerState, opt.opt)
				}
				break

			case 'muteState': {
				let item = String(opt.item)
				let state = String(opt.opt)
				// AVMT takes 10, 11, 20, 21, 30 and 31 (spec 4.5). Buttons saved with
				// 'Not Muted' (item 0): 'on' means unmute everything, 'off' mutes everything.
				if (item == '0') {
					item = '3'
					state = { 0: '1', 1: '0', 2: '2' }[state] ?? state
				}
				cmd = '%1AVMT '
				// toggle
				if ('2' == state) {
					var was = item & (this.projector.muteState[0] * this.projector.muteState[1])
					cmd += item + (was == 0 ? '1' : '0')
				} else {
					// simple on/off
					cmd += item + state
				}
				break
			}

			case 'freezeState':
				cmd = '%2FREZ ' + setToggle(this.projector.freezeState, opt.opt)
				break

			case 'inputToggle':
				// class 2 inputs such as 3A or 6x need %2INPT (spec 4.3)
				cmd = `%${this.inputClass()}INPT ` + opt.inputNum
				break
			case 'volumeUp':
				cmd = '%2SVOL 1'
				break
			case 'volumeDown':
				cmd = '%2SVOL 0'
				break
		}

		if (cmd !== null) {
			if (this.DebugLevel >= 1) {
				this.log('debug', `sending ${cmd} to ${this.config.host}`)
			}

			// reset warning (if any)
			if (this.lastStatus != InstanceStatus.Ok + ';Auth') {
				this.updateStatus(InstanceStatus.Ok, 'Auth OK')
				this.lastStatus = InstanceStatus.Ok + ';Auth'
			}

			this.sendCmd(cmd)
			// follow up with a status update (SVOL has no query, spec 4.23)
			if (!cmd.startsWith('%2SVOL')) {
				this.sendCmd(cmd.slice(0, 7) + '?')
			}
		}

		// log('debug','action():', action);
	}

	init_variables(rebuild = false) {
		const variables = {
			projectorClass: { name: 'Projector Class' },
			projectorName: { name: 'Projector Name' },
			projectorMake: { name: 'Projector Manufacturer' },
			projectorModel: { name: 'Projector Product Name' },
			projectorOther: { name: 'Projector Other Info' },
			errorFan: { name: 'Error Status - Fan' },
			errorLamp: { name: 'Error Status - Lamp' },
			errorTemp: { name: 'Error Status - Temp' },
			errorCover: { name: 'Error Status - Cover' },
			errorFilter: { name: 'Error Status - Filter' },
			errorOther: { name: 'Error Status - Other' },
			freezeState: { name: 'Freeze Status' },
			inputHorzRes: { name: 'Input Horizontal Resolution' },
			recVertRes: { name: 'Recommended Vertical Resolution' },
			recHorzRes: { name: 'Recommended Horizontal Resolution' },
			inputVertRes: { name: 'Input Vertical Resolution' },
			lamp1Hrs: { name: 'Lamp 1 Hours' },
			lamp2Hrs: { name: 'Lamp 2 Hours' },
			lamp3Hrs: { name: 'Lamp 3 Hours' },
			lamp4Hrs: { name: 'Lamp 4 Hours' },
			lamp5Hrs: { name: 'Lamp 5 Hours' },
			lamp6Hrs: { name: 'Lamp 6 Hours' },
			lamp7Hrs: { name: 'Lamp 7 Hours' },
			lamp8Hrs: { name: 'Lamp 8 Hours' },
			lamp1On: { name: 'Lamp 1 On' },
			lamp2On: { name: 'Lamp 2 On' },
			lamp3On: { name: 'Lamp 3 On' },
			lamp4On: { name: 'Lamp 4 On' },
			lamp5On: { name: 'Lamp 5 On' },
			lamp6On: { name: 'Lamp 6 On' },
			lamp7On: { name: 'Lamp 7 On' },
			lamp8On: { name: 'Lamp 8 On' },
			serialNumber: { name: 'Serial Number' },
			softwareVer: { name: 'Software Version' },
			filterUsageTime: { name: 'Filter Usage Time' },
			filterReplacement: { name: 'Filter Replacement Model Number' },
			lampReplacement: { name: 'Lamp Replacement Model Number' },
			muteState: { name: 'Mute Status' },
			powerState: { name: 'Projector Power Status' },
			projectorInput: { name: 'Projector Input' },
		}

		this.setVariableDefinitions(variables)

		if (!rebuild) {
			this.setVariableValues({
				freezeState: 'N/A',
				serialNumber: 'N/A',
				softwareVer: 'N/A',
				lampReplacement: 'N/A',
				filterReplacement: 'N/A',
				filterUsageTime: 'N/A',
				inputHorzRes: 'N/A',
				inputVertRes: 'N/A',
				recHorzRes: 'N/A',
				recVertRes: 'N/A',
			})
		}
	}

	init_feedbacks() {
		const feedbacks = {
			errors: {
				type: 'boolean',
				name: 'Error status',
				description: 'Indicate Error status',
				defaultStyle: {
					color: combineRgb(255, 255, 255),
					bgcolor: combineRgb(200, 0, 0),
				},
				options: [
					{
						type: 'dropdown',
						label: 'Error',
						id: 'error',
						default: 'errorFan',
						choices: CONFIG.ERROR_TYPES,
					},
					{
						type: 'dropdown',
						label: 'Status',
						id: 'errorState',
						default: '0',
						choices: ar2obj(CONFIG.ERROR_STATE),
					},
				],
				callback: async (feedback, context) => {
					return this.projector[feedback.options.error] == feedback.options.errorState
				},
			},
			freezeState: {
				type: 'boolean',
				name: 'Freeze status',
				description: 'Indicate Freeze status',
				defaultStyle: {
					color: combineRgb(255, 255, 255),
					bgcolor: combineRgb(0, 200, 0),
				},
				options: [
					{
						type: 'dropdown',
						label: 'Status',
						id: 'freezeState',
						default: '0',
						choices: ar2obj(CONFIG.ON_OFF_STATE),
					},
				],
				callback: async (feedback, context) => {
					return this.projector.freezeState == feedback.options.freezeState
				},
			},
			lampHour: {
				type: 'boolean',
				name: 'Lamp hours over',
				description: 'Indicate Lamp hours greater than hours',
				defaultStyle: {
					color: combineRgb(255, 255, 255),
					bgcolor: combineRgb(0, 200, 0),
				},
				options: [
					{
						type: 'dropdown',
						label: 'Lamp',
						id: 'lamp',
						default: '1',
						choices: [
							{ id: '1', label: 'Lamp 1' },
							{ id: '2', label: 'Lamp 2' },
							{ id: '3', label: 'Lamp 3' },
							{ id: '4', label: 'Lamp 4' },
							{ id: '5', label: 'Lamp 5' },
							{ id: '6', label: 'Lamp 6' },
							{ id: '7', label: 'Lamp 7' },
							{ id: '8', label: 'Lamp 8' },
						],
					},
					{
						type: 'number',
						label: 'Greater than Hours',
						id: 'lampHour',
						default: 10000,
						min: 0,
						max: 1000000,
					},
				],
				callback: async (feedback, context) => {
					const lamp = this.projector.lamps[Number(feedback.options.lamp) - 1]
					return lamp !== undefined && Number(lamp.hours) > Number(feedback.options.lampHour)
				},
			},
			lampState: {
				type: 'boolean',
				name: 'Lamp Status',
				description: 'Indicate Lamp Status',
				defaultStyle: {
					color: combineRgb(255, 255, 255),
					bgcolor: combineRgb(0, 200, 0),
				},
				options: [
					{
						type: 'dropdown',
						label: 'Lamp',
						id: 'lamp',
						default: '1',
						choices: [
							{ id: '1', label: 'Lamp 1' },
							{ id: '2', label: 'Lamp 2' },
							{ id: '3', label: 'Lamp 3' },
							{ id: '4', label: 'Lamp 4' },
							{ id: '5', label: 'Lamp 5' },
							{ id: '6', label: 'Lamp 6' },
							{ id: '7', label: 'Lamp 7' },
							{ id: '8', label: 'Lamp 8' },
						],
					},
					{
						type: 'dropdown',
						label: 'Status',
						id: 'opt',
						default: '1',
						choices: ar2obj(CONFIG.ON_OFF_STATE),
					},
				],
				callback: async (feedback, context) => {
					const lamp = this.projector.lamps[Number(feedback.options.lamp) - 1]
					return lamp?.on == (feedback.options.opt == '1' ? 'On' : 'Off')
				},
			},
			muteState: {
				type: 'boolean',
				name: 'Mute status',
				description: 'Indicate Mute status',
				defaultStyle: {
					color: combineRgb(255, 255, 255),
					bgcolor: combineRgb(0, 200, 0),
				},
				options: [
					{
						type: 'dropdown',
						label: 'Mute item',
						id: 'item',
						default: '3',
						choices: ar2obj(CONFIG.MUTE_ITEM),
					},
					{
						type: 'dropdown',
						label: 'Status',
						id: 'opt',
						default: '1',
						choices: ar2obj(CONFIG.ON_OFF_STATE),
					},
				],
				callback: async (feedback, context) => {
					// A/V is 'open' only if both are open
					// A is open either A or A/V
					// V is open either V or A/V
					let item = this.projector.muteState[0] & feedback.options.item ? 1 : 0
					let stat = this.projector.muteState[1] == feedback.options.opt ? 1 : 0
					return stat == item
				},
			},
			projectorInput: {
				type: 'boolean',
				name: 'Projector Input',
				description: 'Indicate Projector on Input',
				defaultStyle: {
					color: combineRgb(255, 255, 255),
					bgcolor: combineRgb(0, 200, 0),
				},
				options: [
					{
						type: 'dropdown',
						label: 'Select input',
						id: 'inputNum',
						default: '31',
						choices: this.projector.inputNames,
					},
				],
				callback: async (feedback, context) => {
					return this.projector.inputNum == feedback.options.inputNum
				},
			},
			powerState: {
				type: 'boolean',
				name: 'Power status',
				description: 'Indicate Power status',
				defaultStyle: {
					color: combineRgb(255, 255, 255),
					bgcolor: combineRgb(0, 200, 0),
				},
				options: [
					{
						type: 'dropdown',
						label: 'Status',
						id: 'powerState',
						default: '0',
						choices: ar2obj(CONFIG.POWER_STATE),
					},
				],
				callback: async (feedback, context) => {
					return this.projector.powerState === feedback.options.powerState
				},
			},
		}

		this.setFeedbackDefinitions(feedbacks)
	}

	async getProjectorDetails() {
		//any class

		//Query Projector Name
		this.sendCmd('%1NAME ?')
		//Query Projector Manufacturer
		this.sendCmd('%1INF1 ?')
		//Query Projector Product Name
		this.sendCmd('%1INF2 ?')
		//Query Projector Product Name
		this.sendCmd('%1INFO ?')

		if (this.projector.powerState === '1' && this.needInputs) {
			this.sendCmd(`%${this.inputClass()}INST ?`)
		}

		if (this.projector.class === '2') {
			//Query Serial Number
			this.sendCmd('%2SNUM ?')
			//Query Software Version
			this.sendCmd('%2SVER ?')
			//Query Lamp Replacement
			this.sendCmd('%2RLMP ?')
			//Query Filter Replacement
			this.sendCmd('%2RFIL ?')
			//Query Recommended Resolution
			this.sendCmd('%2RRES ?')
		}
	}

	async poll() {
		let checkHours = false

		// don't reset until password fixed
		if (this.badPassword) {
			return
		}

		// re-connect?
		if (!this.pjConnected) {
			this.init_tcp()
			return
		}
		// wait for class response before sending status requests
		if (this.projector.class === undefined) {
			return
		}

		// time for next query?
		if (this.lastQuery !== null && Date.now() < this.lastQuery + this.pollTime) {
			// delay 'poll' time before next query
			return
		}

		// first time or every 10 minutes
		if (this.lastHours === undefined || Date.now() - this.lastHours > 600000) {
			checkHours = true
			this.lastHours = Date.now()
		}

		//Query Power
		this.sendCmd('%1POWR ?')
		//Query Error Status
		this.sendCmd('%1ERST ?')

		//Query Lamp
		// -- I was going to add this to the 10 minute check
		// -- but the response includes the lamp on status
		// Laser PJ does not have a 'lamp'
		if (!this.projector.isLaser) {
			this.sendCmd('%1LAMP ?')
		}

		//Query Mute Status and input (only valid if PJ is on)
		if (this.projector.powerState == '1') {
			this.sendCmd('%1AVMT ?')
			this.sendCmd(`%${this.inputClass()}INPT ?`)

			if (this.needInputs) {
				this.sendCmd(`%${this.inputClass()}INST ?`)
			}
		}

		//Class 2 Queries
		if (this.projector.class === '2') {
			//Query Freeze Status (only if PJ is on)
			if (this.projector.powerState == '1' && !this.unsupported.has('%2FREZ')) {
				this.sendCmd('%2FREZ ?')
			}
			//Query Filter Usage
			if (checkHours && !this.unsupported.has('%2FILT')) {
				this.sendCmd('%2FILT ?')
			}
		}
		this.lastQuery = Date.now()

		// log('debug','this.projector is', this.projector)
	}

	async getInputName(inputs) {
		// class 2 names the inputs, so start with an empty list
		this.projector.inputNames = []
		this.haveNames = 0
		for (const element of inputs) {
			this.projector.inputNames.push({ id: element, label: null })
			this.sendCmd('%2INNM ?' + element)
		}
	}
}
