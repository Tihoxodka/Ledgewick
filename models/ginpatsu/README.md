# Ginpatsu-chan, the ready model

`ginpatsu.vrm` is what the app offers to a person who has no model of their own ([shared/ready-models.json](../../shared/ready-models.json)).
It is not built into the app or the server: the first window downloads it from here, from a fixed commit.

- **The character:** [銀髪ちゃん](https://hub.vroid.com/en/characters/795763340701219720/models/2128180351690906135) by 無名のしろしろ, a model on
  VRoid Hub. Its [conditions of use](https://hub.vroid.com/license?allowed_to_use_user=everyone&characterization_allowed_user=everyone&corporate_commercial_use=allow&credit=unnecessary&modification=allow&personal_commercial_use=profit&redistribution=allow&sexual_expression=allow&version=1&violent_expression=allow)
  allow everybody to use, change and pass it on, also commercially, without naming the author. They hold for this changed file too; the MIT licence of the
  project is for `make.py` only.
- **What is changed:** the colours of the icon (paper-white hair, amber eyes, ink and cream), and the clothes. The menu of the app offers a sweater, a jacket
  with a turtleneck or the school uniform, and trousers or a skirt of three lengths. The sweater and the trousers are worn at first. All of it is made from the
  meshes of the model itself, nothing comes from elsewhere.

To build it again, download the original from the page above as VRM 0.0 and run:

```sh
python3 -I make.py original.vrm ginpatsu.vrm thumbnail.png   # needs numpy and Pillow
```

After a change, commit the file first and then put the address with that commit, the checksum and the size into `shared/ready-models.json`. The names of the
clothes in the menu are in `packs/languages/<id>/app.json`, `wardrobe.clothes/…`.
