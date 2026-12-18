// Since @companion-module/base 2.0, Companion hands upgrade scripts option values as
// `{ isExpression, value }` objects. These scripts were written when options were plain
// values, so read and write them through these helpers. A plain value is still accepted,
// in case one is passed in.
function getOpt(options, key) {
	const opt = options[key]
	if (opt && typeof opt === 'object' && 'isExpression' in opt) {
		return opt.isExpression ? undefined : opt.value
	}
	return opt
}

function setOpt(options, key, value) {
	options[key] = { isExpression: false, value }
}

export const UpgradeScripts = [
	function (context, props) {
		const result = {
			updatedConfig: null,
			updatedActions: [],
			updatedFeedbacks: [],
		}

		if (props.config) {
			if (props.config.pollTime == undefined || '' == props.config.pollTime) {
				props.config.pollTime = 10
				result.updatedConfig = props.config
			}
		}

		const renames = {
			powerOn: ['powerState', '1'],
			powerOff: ['powerState', '0'],
			shutterOpen: ['muteState', '30'],
			shutterClose: ['muteState', '31'],
			freeze: ['freezeState', '1'],
			unfreeze: ['freezeState', '0'],
		}

		for (let action of props.actions) {
			const rename = renames[action.actionId]
			if (rename) {
				action.actionId = rename[0]
				setOpt(action.options, 'opt', rename[1])
				result.updatedActions.push(action)
			}
		}
		return result
	},

	function (context, props) {
		// was broken in original upgradescipts
		const result = {
			updatedConfig: null,
			updatedActions: [],
			updatedFeedbacks: [],
		}
		return result
	},

	function (context, props) {
		const result = {
			updatedConfig: null,
			updatedActions: [],
			updatedFeedbacks: [],
		}

		for (let action of props.actions) {
			let changed = false
			if ('muteState' == action.actionId) {
				const opt = getOpt(action.options, 'opt')
				if (typeof opt === 'string' && opt.length == 2) {
					// '31' was item 3 (A/V), state 1 (on)
					setOpt(action.options, 'item', opt.slice(0, 1))
					setOpt(action.options, 'opt', opt.slice(1, 2))
					changed = true
				} else if (action.options.item == undefined) {
					setOpt(action.options, 'item', '3')
					changed = true
				}
			}
			if (changed) {
				result.updatedActions.push(action)
			}
		}

		for (let fb of props.feedbacks) {
			if ('muteState' == fb.feedbackId) {
				const muteState = getOpt(fb.options, 'muteState')
				if (typeof muteState === 'string' && muteState.length == 2) {
					setOpt(fb.options, 'item', muteState.slice(0, 1))
					setOpt(fb.options, 'opt', muteState.slice(1, 2))
				}
				delete fb.options.muteState
				result.updatedFeedbacks.push(fb)
			}
		}
		return result
	},

	function (context, props) {
		// The mute action no longer offers 'Not Muted' (item 0): PJLink AVMT has no such item.
		// 'Not Muted: On' unmuted everything, 'Off' muted everything, 'Toggle' toggled both.
		const result = {
			updatedConfig: null,
			updatedActions: [],
			updatedFeedbacks: [],
		}

		for (let action of props.actions) {
			if ('muteState' == action.actionId && getOpt(action.options, 'item') == '0') {
				const state = String(getOpt(action.options, 'opt') ?? '1')
				setOpt(action.options, 'item', '3')
				setOpt(action.options, 'opt', { 0: '1', 1: '0', 2: '2' }[state] ?? state)
				result.updatedActions.push(action)
			}
		}
		return result
	},
]
