export const commandMap = {
    'admin list': { operationId: 'listAdmins', pathParams: [], queryParams: [], hasBody: false, description: 'List admins' },
    'admin create': { operationId: 'createAdmin', pathParams: [], queryParams: [], hasBody: true },
    'matters list': { operationId: 'listMatters', pathParams: [], queryParams: ['page'], hasBody: false, description: 'List matters' },
    'matters get': { operationId: 'getMatter', pathParams: ['id'], queryParams: [], hasBody: false },
    // Shaped like generateCommandMap's output, for describe_command (#213).
    'matters search': {
        operationId: 'searchMatters',
        pathParams: [],
        queryParams: ['status', 'tags'],
        queryFields: [
            { name: 'status', type: 'string', required: true, enum: ['open', 'closed'], description: 'Matter status' },
            { name: 'tags', type: 'string[]', required: false },
        ],
        hasBody: true,
        bodyFields: [{ name: 'priority', type: 'number', required: false, enum: [1, 2, 3] }],
        description: 'Search matters',
    },
};
