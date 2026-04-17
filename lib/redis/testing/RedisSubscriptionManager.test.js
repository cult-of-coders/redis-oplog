import { assert } from 'chai';
import RedisSubscriptionManager from '../RedisSubscriptionManager';
import { RedisPipe } from '../../constants';

describe('RedisSubscriptionManager', function () {
  it('uses the observable collection direct collection when refetching docs', async function () {
    const docId = 'doc-id';
    const collection = {
      async findOneAsync() {
        throw new Error('hooked collection should not be used');
      },
    };

    let selectorArg;
    let optionsArg;
    const directCollection = {
      async findOneAsync(selector, options) {
        selectorArg = selector;
        optionsArg = options;

        return { _id: selector, title: 'Theme' };
      },
    };

    const subscribers = [
      {
        getFieldsOfInterest() {
          return ['title'];
        },
        observableCollection: {
          directCollection,
        },
      },
    ];

    const doc = await RedisSubscriptionManager.getDoc(collection, subscribers, {
      [RedisPipe.DOC]: { _id: docId },
    });

    assert.equal(selectorArg, docId);
    assert.deepEqual(optionsArg, {
      fields: { title: 1 },
    });
    assert.deepEqual(doc, {
      _id: docId,
      title: 'Theme',
    });
  });
});
