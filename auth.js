import crypto from 'crypto'

// Legacy authentication: MD5 of the projector's random number and the password (spec 5.1)
export function md5Auth(projectorRandom, password) {
	return crypto
		.createHash('md5')
		.update(projectorRandom + password, 'utf-8')
		.digest('hex')
}

// PJLink 2.10 authentication: the controller's random number, then SHA256 of
// (projector random XOR controller random, as hex) + password (spec 5.1, (1-4) and (1-5))
export function sha256Auth(controllerRandomHex, xorHex, password) {
	return (
		controllerRandomHex +
		crypto
			.createHash('sha256')
			.update(xorHex + password, 'utf-8')
			.digest('hex')
	)
}
