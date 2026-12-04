export async function encryptWithPassword(
	data: string,
	password: string,
): Promise<string> {
	const encoder = new TextEncoder();
	const dataBuffer = encoder.encode(data);

	const passwordBuffer = encoder.encode(password);
	const keyMaterial = await crypto.subtle.importKey(
		'raw',
		passwordBuffer,
		{ name: 'PBKDF2' },
		false,
		['deriveKey'],
	);

	const salt = crypto.getRandomValues(new Uint8Array(16));

	const key = await crypto.subtle.deriveKey(
		{
			name: 'PBKDF2',
			salt: salt,
			iterations: 100000,
			hash: 'SHA-256',
		},
		keyMaterial,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt'],
	);

	const iv = crypto.getRandomValues(new Uint8Array(12));

	const encrypted = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv: iv },
		key,
		dataBuffer,
	);

	const result = new Uint8Array(salt.length + iv.length + encrypted.byteLength);
	result.set(salt, 0);
	result.set(iv, salt.length);
	result.set(new Uint8Array(encrypted), salt.length + iv.length);

	return btoa(String.fromCharCode(...result));
}

export async function decryptWithPassword(
	encryptedData: string,
	password: string,
): Promise<string> {
	try {
		const encoder = new TextEncoder();
		const decoder = new TextDecoder();

		const data = new Uint8Array(
			atob(encryptedData)
				.split('')
				.map((c) => c.charCodeAt(0)),
		);

		const salt = data.slice(0, 16);
		const iv = data.slice(16, 28);
		const encrypted = data.slice(28);

		const passwordBuffer = encoder.encode(password);
		const keyMaterial = await crypto.subtle.importKey(
			'raw',
			passwordBuffer,
			{ name: 'PBKDF2' },
			false,
			['deriveKey'],
		);

		const key = await crypto.subtle.deriveKey(
			{
				name: 'PBKDF2',
				salt: salt,
				iterations: 100000,
				hash: 'SHA-256',
			},
			keyMaterial,
			{ name: 'AES-GCM', length: 256 },
			false,
			['decrypt'],
		);

		const decrypted = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: iv },
			key,
			encrypted,
		);

		return decoder.decode(decrypted);
	} catch (_error) {
		throw new Error(
			'Failed to decrypt secret - invalid password or corrupted data',
		);
	}
}
